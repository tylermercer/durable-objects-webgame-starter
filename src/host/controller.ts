import { newWebSocketRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type { ControllerApi, ControllerCallbacks, RTCSignal } from "../lib/signaling-api";
import { ConnectionOrchestrator } from "@transport/connectionOrchestrator";
import type { GameTransport, IdentityMessage } from "@transport/transport";
import { loadControllerGame } from "@contract/gameSource";
import type { ControllerGameInstance } from "@contract/gameTypes";
import { getOrCreateRejoinToken, persistRejoinToken, clearRejoinToken, hasRejoinToken, getSavedName, saveName, sanitizeName } from "../utils/deviceIdentity";
import { isController } from "../utils/isController";
import { buildJoinUrl } from "@utils/buildJoinUrl";
import { createLogger } from "@utils/logger";

const logger = createLogger("ControllerHost");

export interface ControllerContext {
  peerConnection: GameTransport | null;
  isFirstPlayer: () => boolean;
}

class ControllerCallbacksHandler extends RpcTarget implements ControllerCallbacks {
  constructor(private app: ControllerApp) {
    super();
  }

  onConsoleReady() {
    this.app.initiateWebRTC();
  }

  onConsoleGone() {
    this.app.handleConsoleGone();
  }

  onKicked() {
    this.app.handleKicked();
  }

  onSignal(signal: RTCSignal) {
    this.app.handleSignal(signal);
  }

  onFirstPlayerChanged(id: string | null) {
    this.app.handleFirstPlayerChanged(id);
  }

  onRelayInput(payload: unknown) {
    this.app.handleRelayInput(payload);
  }

  onRelayControl(payload: unknown) {
    this.app.handleRelayControl(payload);
  }
}

export class ControllerApp {
  code: string;
  id: string = "";
  name: string = "";
  color: string = "";
  isFirstPlayer: boolean = false;
  api: RpcStub<ControllerApi> | null = null;
  pc: GameTransport | null = null;
  orchestrator: ConnectionOrchestrator | null = null;
  reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  activeGame: ControllerGameInstance | null = null;
  chosenName: string = "";
  private loadGameToken = 0;
  hasSubmittedName: boolean = false;
  wasKicked: boolean = false;
  wakeLock: WakeLockSentinel | null = null;

  constructor() {
    const params = new URLSearchParams(window.location.search);
    this.code = (params.get("code") || "").toUpperCase();
    logger.info(`ControllerApp initialized with room code: ${this.code}`);
  }

  async requestWakeLock() {
    if ("wakeLock" in navigator && !this.wakeLock) {
      try {
        this.wakeLock = await navigator.wakeLock.request("screen");
        this.wakeLock.addEventListener("release", () => {
          this.wakeLock = null;
        });
        logger.info("Screen Wake Lock acquired");
      } catch (err) {
        logger.warn("Failed to acquire Screen Wake Lock:", err);
      }
    }
  }

  isFullscreenActive(): boolean {
    return !!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement ||
      (document as any).msFullscreenElement
    );
  }

  async requestFullscreen(element: HTMLElement = document.documentElement): Promise<void> {
    try {
      if (element.requestFullscreen) {
        await element.requestFullscreen();
      } else if ((element as any).webkitRequestFullscreen) {
        await (element as any).webkitRequestFullscreen();
      } else if ((element as any).mozRequestFullScreen) {
        await (element as any).mozRequestFullScreen();
      } else if ((element as any).msRequestFullscreen) {
        await (element as any).msRequestFullscreen();
      }
    } catch (err) {
      logger.warn("Request fullscreen failed:", err);
    }
  }

  updateFullscreenButtonVisibility() {
    const fullscreenBtn = document.getElementById("controller-menu-fullscreen-btn");
    if (!fullscreenBtn) return;

    if (this.hasSubmittedName && !this.isFullscreenActive()) {
      fullscreenBtn.classList.remove("u-hidden");
    } else {
      fullscreenBtn.classList.add("u-hidden");
    }
  }

  setupFullscreenAndWakeLockListeners() {
    const fullscreenEvents = [
      "fullscreenchange",
      "webkitfullscreenchange",
      "mozfullscreenchange",
      "MSFullscreenChange",
    ];

    for (const evt of fullscreenEvents) {
      document.addEventListener(evt, () => {
        this.updateFullscreenButtonVisibility();
      });
    }

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.hasSubmittedName) {
        this.requestWakeLock();
        this.updateFullscreenButtonVisibility();
      }
    });

  }

  setupMenu() {
    const menu = document.getElementById("controller-menu-modal") as HTMLDialogElement | null;
    const menuBtn = document.getElementById("controller-menu-btn");
    const closeBtn = document.getElementById("controller-menu-close-btn");
    const fullscreenBtn = document.getElementById("controller-menu-fullscreen-btn");
    const renameForm = document.getElementById("controller-rename-form") as HTMLFormElement | null;
    const renameInput = document.getElementById("controller-rename-input") as HTMLInputElement | null;
    const switchForm = document.getElementById("controller-switch-form") as HTMLFormElement | null;
    const switchInput = document.getElementById("controller-switch-input") as HTMLInputElement | null;

    const closeMenu = () => {
      if (menu?.open) menu.close();
    };

    menuBtn?.addEventListener("click", () => {
      if (!menu) return;
      if (renameInput) renameInput.value = this.name || this.chosenName;
      if (switchInput) switchInput.value = "";
      this.setRenameStatus("");
      this.updateFullscreenButtonVisibility();
      if (!menu.open) menu.showModal();
    });

    closeBtn?.addEventListener("click", closeMenu);
    menu?.addEventListener("click", (e) => {
      if (e.target === menu) closeMenu();
    });

    fullscreenBtn?.addEventListener("click", () => {
      closeMenu();
      this.requestFullscreen();
    });

    renameForm?.addEventListener("submit", (e) => {
      e.preventDefault();
      this.renameTo(renameInput?.value || "");
    });

    switchForm?.addEventListener("submit", (e) => {
      e.preventDefault();
      const code = (switchInput?.value || "").trim().toUpperCase();
      if (!code) return;
      if (code === this.code) {
        closeMenu();
        return;
      }
      window.location.href = buildJoinUrl(window.location.origin, encodeURIComponent(code));
    });
  }

  private setRenameStatus(text: string) {
    const el = document.getElementById("controller-rename-status");
    if (el) el.textContent = text;
  }

  async renameTo(raw: string) {
    const clean = sanitizeName(raw);
    if (!clean) {
      this.setRenameStatus("Please enter a name.");
      return;
    }

    // Remember locally first so a reconnect (which re-sends chosenName on
    // join) applies the new name even if the live rename can't be sent.
    saveName(clean);
    this.chosenName = clean;

    if (!this.api || !this.id) {
      this.name = clean;
      this.updatePlayerInfo(this.name, this.color);
      this.setRenameStatus("Saved. It will apply when you reconnect.");
      return;
    }

    this.setRenameStatus("Saving...");
    try {
      const res = await this.api.rename(clean);
      this.name = res.name;
      this.updatePlayerInfo(this.name, this.color);
      this.setRenameStatus("Saved.");
    } catch (err) {
      logger.warn("Rename failed:", err);
      this.setRenameStatus("Couldn't save your name. Try again.");
    }
  }

  async init() {
    this.setupFullscreenAndWakeLockListeners();
    this.setupMenu();

    const savedName = getSavedName();
    const canAutoRejoin = hasRejoinToken(this.code);
    const nameScreen = document.getElementById("name-screen");
    const controllerMain = document.getElementById("controller-main");
    const nameInput = document.getElementById("player-name-input") as HTMLInputElement;
    const nameForm = document.getElementById("name-form") as HTMLFormElement;

    if (nameInput && savedName) {
      nameInput.value = savedName;
    }

    if (savedName && sanitizeName(savedName) && canAutoRejoin) {
      this.chosenName = savedName;
      this.hasSubmittedName = true;
      if (nameScreen) nameScreen.classList.add("u-hidden");
      if (controllerMain) controllerMain.classList.remove("u-hidden");
      this.requestWakeLock();
      this.updateFullscreenButtonVisibility();
      this.startConnection();
    } else if (nameForm && nameScreen && controllerMain) {
      nameScreen.classList.remove("u-hidden");
      controllerMain.classList.add("u-hidden");
      nameForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const raw = nameInput?.value || "";
        const clean = sanitizeName(raw);
        if (clean) {
          saveName(clean);
          this.chosenName = clean;
        }
        this.hasSubmittedName = true;
        this.requestFullscreen();
        this.requestWakeLock();
        if (nameScreen) nameScreen.classList.add("u-hidden");
        if (controllerMain) controllerMain.classList.remove("u-hidden");
        this.updateFullscreenButtonVisibility();
        this.startConnection();
      });
    } else {
      this.startConnection();
    }
  }

  private startConnection() {
    this.wasKicked = false;
    this.updateStatus("Connecting to signaling server...");
    this.connectSignaling();
  }

  handleFirstPlayerChanged(firstPlayerId: string | null) {
    this.isFirstPlayer = (firstPlayerId === this.id);
    logger.info(`First player changed. Am host: ${this.isFirstPlayer}`);
    this.updatePlayerInfo(this.name, this.color);
  }

  connectSignaling() {
    if (!this.code) {
      logger.error("Missing room code in URL");
      this.updateStatus("Error: Missing room code.");
      return;
    }

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/api/signaling?code=${this.code}&role=controller`;
    logger.info(`Connecting to signaling server at ${wsUrl}`);

    try {
      this.api = newWebSocketRpcSession<ControllerApi>(wsUrl);

      this.api.onRpcBroken(() => {
        logger.warn("Signaling RPC session broken");
        this.scheduleReconnect();
      });

      const callbacks = new ControllerCallbacksHandler(this);
      const token = getOrCreateRejoinToken(this.code);

      this.api.join(callbacks, token, this.chosenName || undefined).then(res => {
        this.reconnectAttempt = 0;
        this.id = res.id;
        this.name = res.name;
        this.isFirstPlayer = res.isFirstPlayer;
        if (res.rejoinToken) {
          persistRejoinToken(res.rejoinToken, this.code);
        }
        logger.info(`Joined room ${this.code} as player '${res.name}' (id: ${res.id}, host: ${res.isFirstPlayer}, consoleConnected: ${res.consoleConnected})`);
        this.updatePlayerInfo(this.name, this.color);

        if (res.consoleConnected) {
          this.initiateWebRTC();
        } else {
          this.updateStatus(`Connected as ${this.name}. Waiting for console...`);
        }
      }).catch(err => {
        logger.error("Failed to join as controller:", err);
        const msg = String(err?.message || err);
        if (msg.includes("removed from this session")) {
          this.handleKicked();
        } else if (msg.includes("Room is full") || msg.includes("limit")) {
          this.showRoomFullModal(msg);
        } else {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      logger.error("Signaling error:", err);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.wasKicked) return;
    this.updateStatus("Signaling broken. Reconnecting...");
    const base = Math.min(30000, 1000 * 2 ** this.reconnectAttempt);
    const jitter = Math.random() * base * 0.3;
    const delay = Math.round(base + jitter);
    logger.info(`Scheduling signaling reconnect attempt ${this.reconnectAttempt + 1} in ${delay}ms`);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAttempt++;
      this.connectSignaling();
    }, delay);
  }

  private async loadGame() {
    const token = ++this.loadGameToken;
    this.activeGame?.destroy?.();
    this.activeGame = null;

    if (!this.pc) return;

    try {
      const { createGame } = await loadControllerGame(new URL(window.location.href));
      if (token !== this.loadGameToken || !this.pc) return;
      this.activeGame = createGame({
        peerConnection: this.pc,
        isFirstPlayer: () => this.isFirstPlayer,
      });
    } catch (err) {
      logger.error("Failed to load controller game logic:", err);
    }
  }

  async initiateWebRTC() {
    logger.info("Initiating ConnectionOrchestrator for WebRTC/relay connection...");
    this.orchestrator?.close();

    this.orchestrator = new ConnectionOrchestrator(
      {
        isInitiator: true,
        getApi: () => this.api,
      },
      {
        onSignal: (signal) => {
          this.api?.sendSignal(signal);
        },
        onTransportChange: (transport) => {
          logger.info(`Transport changed -> ${transport.mode}`);
          this.pc = transport;
          if (transport.mode === "relay") {
            this.updateStatus("Connected to Console (Relay)");
          } else {
            this.updateStatus("Negotiating WebRTC with console...");
          }
          this.loadGame();
        },
        onStateChange: (state) => {
          logger.info(`WebRTC connection state -> ${state}`);
          if (state === "connected") {
            this.updateStatus("Connected to Console!");
          } else {
            this.updateStatus(`Connection state: ${state}`);
          }
        },
        onControlMessage: (msg) => {
          if (msg.type === "identity") {
            const identityMsg = msg as IdentityMessage;
            logger.info(`Received identity update: name='${identityMsg.name}', color='${identityMsg.color}'`);
            this.name = identityMsg.name;
            this.color = identityMsg.color;
            this.updatePlayerInfo(this.name, this.color);
          }
        },
      }
    );

    if (this.orchestrator.transport.mode === "p2p") {
      try {
        logger.info("Creating local WebRTC SDP offer to send to console");
        const offer = await this.orchestrator.createOffer();
        this.api?.sendSignal({ sdp: offer });
      } catch (err) {
        logger.error("Failed to create offer:", err);
      }
    }
  }

  handleConsoleGone() {
    logger.warn("Console disconnected. Cleaning up transport and active game");
    this.orchestrator?.close();
    this.orchestrator = null;
    this.activeGame?.destroy?.();
    this.activeGame = null;
    this.pc = null;
    this.updateStatus("Console disconnected. Waiting for console...");
  }

  handleKicked() {
    logger.warn("Controller was kicked from room. Resetting state and memory.");
    this.wasKicked = true;
    clearRejoinToken(this.code);

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.orchestrator?.close();
    this.orchestrator = null;
    this.activeGame?.destroy?.();
    this.activeGame = null;
    this.pc = null;

    try {
      (this.api as any)?.[Symbol.dispose]?.();
    } catch {
      // Ignore RPC disposal error
    }
    this.api = null;

    this.id = "";
    this.name = "";
    this.color = "";
    this.isFirstPlayer = false;
    this.hasSubmittedName = false;
    this.chosenName = "";

    const nameScreen = document.getElementById("name-screen");
    const controllerMain = document.getElementById("controller-main");
    if (nameScreen) nameScreen.classList.remove("u-hidden");
    if (controllerMain) controllerMain.classList.add("u-hidden");
    this.updateFullscreenButtonVisibility();
  }

  handleSignal(signal: RTCSignal) {
    const sigType = "sdp" in signal && signal.sdp ? `SDP (${signal.sdp.type})` : "ICE candidate";
    logger.info(`Received RTCSignal from console: ${sigType}`);
    if (this.orchestrator) {
      this.orchestrator.handleSignal(signal).catch((err) => {
        logger.error("Error handling signal from console:", err);
      });
    }
  }

  handleRelayInput(payload: unknown) {
    logger.debug("Received relay input message from console");
    if (!this.orchestrator) {
      this.initiateWebRTC();
    }
    this.orchestrator?.handleRelayInput(payload);
  }

  handleRelayControl(payload: unknown) {
    logger.debug("Received relay control message from console");
    if (!this.orchestrator) {
      this.initiateWebRTC();
    }
    this.orchestrator?.handleRelayControl(payload);
  }

  updateStatus(text: string) {
    const statusEl = document.getElementById("controller-status");
    if (statusEl) statusEl.textContent = text;
  }

  private showRoomFullModal(message: string) {
    logger.warn(`Controller join failed because room is full: ${message}`);
    this.orchestrator?.close();
    this.orchestrator = null;
    this.activeGame?.destroy?.();
    this.activeGame = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const msgEl = document.getElementById("controller-full-message");
    if (msgEl) {
      msgEl.textContent = message;
    }

    const modal = document.getElementById("controller-full-modal") as HTMLDialogElement | null;
    if (modal && !modal.open) {
      modal.showModal();
    }

    const closeBtn = document.getElementById("controller-full-close-btn");
    if (closeBtn) {
      closeBtn.onclick = () => {
        window.location.href = "/";
      };
    }
  }

  updatePlayerInfo(name: string, color: string) {
    const nameEl = document.getElementById("player-name");
    if (nameEl) {
      nameEl.textContent = `${name || "Controller"}${this.isFirstPlayer ? " (Host)" : ""}`;
    }

    const headerEl = document.getElementById("controller-header");
    if (headerEl && color) {
      headerEl.style.backgroundColor = color;
      headerEl.style.color = "#ffffff";
    }
  }
}

if (typeof window !== "undefined" && isController()) {
  window.addEventListener("DOMContentLoaded", () => {
    const app = new ControllerApp();
    app.init();
  });
}
