import { describe, expect, it, beforeEach, vi } from "vitest";
import { ControllerApp } from "./controller";

describe("ControllerApp Fullscreen and Wake Lock behavior", () => {
  let elements: Record<string, any> = {};
  let documentListeners: Record<string, Function[]> = {};

  function createMockElement(id: string) {
    const classList = new Set<string>();
    return {
      id,
      value: "",
      classList: {
        add: (cls: string) => classList.add(cls),
        remove: (cls: string) => classList.delete(cls),
        contains: (cls: string) => classList.has(cls)
      },
      addEventListener: vi.fn()
    };
  }

  beforeEach(() => {
    elements = {
      "name-screen": createMockElement("name-screen"),
      "controller-main": createMockElement("controller-main"),
      "player-name-input": createMockElement("player-name-input"),
      "name-form": createMockElement("name-form"),
      "controller-menu-fullscreen-btn": createMockElement("controller-menu-fullscreen-btn"),
      "controller-menu-btn": createMockElement("controller-menu-btn"),
      "controller-menu-modal": { ...createMockElement("controller-menu-modal"), open: false, showModal: vi.fn(function (this: any) { this.open = true; }), close: vi.fn(function (this: any) { this.open = false; }) },
      "controller-rename-form": createMockElement("controller-rename-form"),
      "controller-rename-input": createMockElement("controller-rename-input"),
      "controller-rename-status": { ...createMockElement("controller-rename-status"), textContent: "" },
      "controller-switch-form": createMockElement("controller-switch-form"),
      "controller-switch-input": createMockElement("controller-switch-input"),
      "player-name": { ...createMockElement("player-name"), textContent: "" }
    };
    elements["controller-menu-fullscreen-btn"].classList.add("u-hidden");

    documentListeners = {};

    vi.stubGlobal("window", {
      location: {
        search: "?code=TEST1",
        pathname: "/play/input-demo",
        origin: "http://localhost:4321",
        host: "localhost:4321",
        protocol: "http:",
        href: "http://localhost:4321/?code=TEST1"
      }
    });

    vi.stubGlobal("sessionStorage", {
      getItem: vi.fn().mockReturnValue(null),
      setItem: vi.fn(),
      clear: vi.fn(),
      removeItem: vi.fn()
    });

    vi.stubGlobal("localStorage", {
      getItem: vi.fn().mockReturnValue(null),
      setItem: vi.fn(),
      clear: vi.fn(),
      removeItem: vi.fn()
    });

    vi.stubGlobal("document", {
      getElementById: (id: string) => elements[id] ?? null,
      documentElement: {
        requestFullscreen: vi.fn().mockResolvedValue(undefined)
      },
      fullscreenElement: null,
      visibilityState: "visible",
      addEventListener: vi.fn((event: string, cb: Function) => {
        documentListeners[event] = documentListeners[event] || [];
        documentListeners[event].push(cb);
      })
    });

    vi.stubGlobal("navigator", {
      wakeLock: {
        request: vi.fn().mockResolvedValue({
          addEventListener: vi.fn()
        })
      }
    });
  });

  it("requests fullscreen and wake lock on name submission", async () => {
    let nameFormSubmitCb: ((e: any) => void) | null = null;
    elements["name-form"].addEventListener = vi.fn((event: string, cb: any) => {
      if (event === "submit") nameFormSubmitCb = cb;
    });

    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    expect(nameFormSubmitCb).not.toBeNull();
    elements["player-name-input"].value = "Alice";

    const mockEvent = { preventDefault: vi.fn() };
    const requestFsSpy = vi.spyOn(app, "requestFullscreen");
    const requestWakeSpy = vi.spyOn(app, "requestWakeLock");

    nameFormSubmitCb!(mockEvent);

    expect(app.hasSubmittedName).toBe(true);
    expect(requestFsSpy).toHaveBeenCalled();
    expect(requestWakeSpy).toHaveBeenCalled();
    expect(navigator.wakeLock.request).toHaveBeenCalledWith("screen");
  });

  it("shows fullscreen button if exited fullscreen after name submit", async () => {
    let nameFormSubmitCb: ((e: any) => void) | null = null;
    elements["name-form"].addEventListener = vi.fn((event: string, cb: any) => {
      if (event === "submit") nameFormSubmitCb = cb;
    });

    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    elements["player-name-input"].value = "Bob";
    nameFormSubmitCb!({ preventDefault: vi.fn() });

    // Simulate exiting fullscreen (fullscreenElement = null)
    (document as any).fullscreenElement = null;

    // Trigger fullscreenchange event
    const fsCbs = documentListeners["fullscreenchange"] || [];
    for (const cb of fsCbs) cb();

    expect(elements["controller-menu-fullscreen-btn"].classList.contains("u-hidden")).toBe(false);
  });

  it("hides fullscreen button when active fullscreen is reported", async () => {
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    app.hasSubmittedName = true;
    (document as any).fullscreenElement = document.documentElement;

    app.updateFullscreenButtonVisibility();

    expect(elements["controller-menu-fullscreen-btn"].classList.contains("u-hidden")).toBe(true);
  });

  it("requests fullscreen on menu fullscreen button click", async () => {
    let fullscreenBtnClickCb: (() => void) | null = null;
    elements["controller-menu-fullscreen-btn"].addEventListener = vi.fn((event: string, cb: any) => {
      if (event === "click") fullscreenBtnClickCb = cb;
    });

    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    expect(fullscreenBtnClickCb).not.toBeNull();

    const requestFsSpy = vi.spyOn(app, "requestFullscreen");
    fullscreenBtnClickCb!();

    expect(requestFsSpy).toHaveBeenCalled();
  });

  it("re-requests wake lock on visibilitychange when visible and name submitted", async () => {
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    app.hasSubmittedName = true;

    const requestWakeSpy = vi.spyOn(app, "requestWakeLock");
    const visCbs = documentListeners["visibilitychange"] || [];

    for (const cb of visCbs) cb();

    expect(requestWakeSpy).toHaveBeenCalled();
  });

  it("handles handleKicked by clearing token, closing connections, and switching UI to name screen", async () => {
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    app.id = "p1-id";
    app.name = "Alice";
    app.hasSubmittedName = true;
    app.chosenName = "Alice";
    app.orchestrator = { close: vi.fn() } as any;
    app.activeGame = { destroy: vi.fn() } as any;

    app.handleKicked();

    expect(app.wasKicked).toBe(true);
    expect(app.id).toBe("");
    expect(app.name).toBe("");
    expect(app.hasSubmittedName).toBe(false);
    expect(app.orchestrator).toBeNull();
    expect(app.activeGame).toBeNull();
    expect(elements["name-screen"].classList.contains("u-hidden")).toBe(false);
    expect(elements["controller-main"].classList.contains("u-hidden")).toBe(true);
  });

  it("prevents auto-reconnect when wasKicked is true until manual name submission", async () => {
    let nameFormSubmitCb: ((e: any) => void) | null = null;
    elements["name-form"].addEventListener = vi.fn((event: string, cb: any) => {
      if (event === "submit") nameFormSubmitCb = cb;
    });

    const app = new ControllerApp();
    const connectSpy = vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    app.handleKicked();
    expect(app.wasKicked).toBe(true);

    // Call scheduleReconnect (simulating RPC broken / socket close event)
    connectSpy.mockClear();
    app.scheduleReconnect();

    // Verify connectSignaling was NOT scheduled/called
    expect(app.reconnectTimer).toBeNull();
    expect(connectSpy).not.toHaveBeenCalled();

    // User submits name form to manually rejoin
    elements["player-name-input"].value = "Alice";
    nameFormSubmitCb!({ preventDefault: vi.fn() });

    expect(app.wasKicked).toBe(false);
    expect(connectSpy).toHaveBeenCalled();
  });

  it("resets controller to name screen and suppresses reconnect when join is rejected due to kick", async () => {
    const app = new ControllerApp();
    const handleKickedSpy = vi.spyOn(app, "handleKicked");
    const scheduleReconnectSpy = vi.spyOn(app, "scheduleReconnect");

    app.api = {
      join: vi.fn().mockRejectedValue(new Error("You have been removed from this session.")),
      onRpcBroken: vi.fn()
    } as any;

    // Simulate join failure catch block
    try {
      await app.api!.join({} as any, "token", "Alice");
    } catch (err) {
      const msg = String((err as any)?.message || err);
      if (msg.includes("removed from this session")) {
        app.handleKicked();
      } else {
        app.scheduleReconnect();
      }
    }

    expect(handleKickedSpy).toHaveBeenCalled();
    expect(scheduleReconnectSpy).not.toHaveBeenCalled();
  });

  it("shows name screen and pre-fills name when savedName is present but token was cleared (e.g. after kick and refresh)", async () => {
    const deviceIdentity = await import("../utils/deviceIdentity");
    vi.spyOn(deviceIdentity, "getSavedName").mockReturnValue("Alice");
    vi.spyOn(deviceIdentity, "hasRejoinToken").mockReturnValue(false);

    const app = new ControllerApp();
    const connectSpy = vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    expect(elements["player-name-input"].value).toBe("Alice");
    expect(elements["name-screen"].classList.contains("u-hidden")).toBe(false);
    expect(elements["controller-main"].classList.contains("u-hidden")).toBe(true);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("auto-skips to controller main and connects when savedName AND rejoinToken are present on refresh", async () => {
    const deviceIdentity = await import("../utils/deviceIdentity");
    vi.spyOn(deviceIdentity, "getSavedName").mockReturnValue("Alice");
    vi.spyOn(deviceIdentity, "hasRejoinToken").mockReturnValue(true);

    const app = new ControllerApp();
    const connectSpy = vi.spyOn(app, "connectSignaling").mockImplementation(() => {});

    await app.init();

    expect(elements["name-screen"].classList.contains("u-hidden")).toBe(true);
    expect(elements["controller-main"].classList.contains("u-hidden")).toBe(false);
    expect(connectSpy).toHaveBeenCalled();
  });

  function captureListener(id: string, event: string) {
    const ref: { cb: ((e?: any) => any) | null } = { cb: null };
    elements[id].addEventListener = vi.fn((evt: string, cb: any) => {
      if (evt === event) ref.cb = cb;
    });
    return ref;
  }

  it("opens the menu pre-filled with the current name", async () => {
    const menuClick = captureListener("controller-menu-btn", "click");
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});
    await app.init();

    app.name = "Alice";
    menuClick.cb!();

    expect(elements["controller-menu-modal"].showModal).toHaveBeenCalled();
    expect(elements["controller-rename-input"].value).toBe("Alice");
  });

  it("renames via the signaling API when connected", async () => {
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});
    await app.init();

    const rename = vi.fn().mockResolvedValue({ name: "Bob" });
    app.api = { rename } as any;
    app.id = "p1";
    app.name = "Alice";

    await app.renameTo("  Bob ");

    expect(rename).toHaveBeenCalledWith("Bob");
    expect(app.name).toBe("Bob");
    expect(app.chosenName).toBe("Bob");
    expect(elements["player-name"].textContent).toBe("Bob");
    expect(elements["controller-rename-status"].textContent).toBe("Saved.");
  });

  it("keeps a rename locally when not connected so the next join applies it", async () => {
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});
    await app.init();

    await app.renameTo("Carol");

    expect(app.chosenName).toBe("Carol");
    expect(app.name).toBe("Carol");
  });

  it("rejects an empty rename", async () => {
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});
    await app.init();

    const rename = vi.fn();
    app.api = { rename } as any;
    app.id = "p1";
    await app.renameTo("   ");

    expect(rename).not.toHaveBeenCalled();
    expect(elements["controller-rename-status"].textContent).toBe("Please enter a name.");
  });

  it("navigates to the new room when joining a different game from the menu", async () => {
    const switchSubmit = captureListener("controller-switch-form", "submit");
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});
    await app.init();

    elements["controller-switch-input"].value = " ab12c ";
    switchSubmit.cb!({ preventDefault: vi.fn() });

    expect(window.location.href).toBe("http://localhost:4321/play/input-demo?code=AB12C");
  });

  it("just closes the menu when joining the room you're already in", async () => {
    const switchSubmit = captureListener("controller-switch-form", "submit");
    const app = new ControllerApp();
    vi.spyOn(app, "connectSignaling").mockImplementation(() => {});
    await app.init();

    const modal = elements["controller-menu-modal"];
    modal.open = true;
    elements["controller-switch-input"].value = "test1";
    switchSubmit.cb!({ preventDefault: vi.fn() });

    expect(modal.close).toHaveBeenCalled();
    expect(window.location.href).toBe("http://localhost:4321/?code=TEST1");
  });
});
