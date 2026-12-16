import { drawGuide, durations, type Guide } from "./staging-guide";

interface Modal {
  root: HTMLElement;
  dismiss(): void;
  onDismiss(handler: () => void): unknown;
}
interface Host {
  manifest: {name: string};
  ui: { showModal(options: {title: string; width: number; maxHeight: number}): Modal };
  onBackendMessage(handler: (raw: unknown) => void): () => void;
  sendToBackend(message: unknown): void;
}

export function showUpdate(host: Host, branch?: unknown, desktop = false): () => void {
  // Attribute the dialog to the extension that opened it. Later requests share it.
  const name = host.manifest.name;
  const existing = document.querySelector<HTMLElement>("[data-lv-staging-guide]");
  const others = existing?.shadowRoot?.querySelector<HTMLElement>(".others");
  if (existing && others) {
    if (existing.dataset.lvStagingGuide === name ||
        Array.from(others.querySelectorAll("b")).some(el => el.textContent === name)) return () => {};
    const label = document.createElement("b");
    label.textContent = name;
    others.append(label);
    others.hidden = false;
    return () => {
      label.remove();
      others.hidden = !others.querySelector("b");
    };
  }
  // The Android shell sets this flag only for its embedded server. Remote connections
  // from the same app still need the server owner's instructions.
  const localApk = (window as Window & { __LUMIVERSE_ANDROID_LOCAL__?: boolean }).__LUMIVERSE_ANDROID_LOCAL__ === true;
  const appHosted = localApk || desktop;
  const warning = localApk
    ? "Error! This extension needs a newer Lumiverse Android app. Your server runs on this device and updates with the APK."
    : desktop
    ? "Error! This extension needs a newer version of Lumiverse Desktop. The server is built into the app, so update the app on the computer running it."
    : branch === "main"
    ? "Error! Please update your Lumiverse build. If you are up to date but still getting this error, you are on the wrong branch! Please switch to the staging branch of Lumiverse. You can do this in your operator settings menu. See the discord for help."
    : branch === "staging"
      ? "Error! Your Lumiverse staging build needs an update. Ask the server owner to open Settings → Operator and select Check for Updates. If no update is available, see the Discord for help."
      : "Error! Please update Lumiverse. We couldn’t confirm your branch. Ask the server owner to check Settings → Operator. If Branch says main, see the staging guide below.";
  const modal = host.ui.showModal({ title: name + " · Lumiverse update required", width: appHosted ? 500 : 680, maxHeight: 810 });
  const root = modal.root;
  root.dataset.lvStagingGuide = name;
  const pane = root.attachShadow({mode:"open"});
  pane.innerHTML = `<style>
    :host{display:block;outline:none;color:var(--lumiverse-text,#ebebf5);font:400 15px/1.55 "Segoe UI",system-ui,sans-serif}
    *{box-sizing:border-box}
    button{appearance:none;border:0;background:none;cursor:pointer;font:inherit;color:inherit}
    button:focus-visible,input:focus-visible{outline:3px solid #9b87f3;outline-offset:3px}
    .notice{display:flex;gap:13px;align-items:start;margin:3px 3px 19px}
    .notice svg{width:22px;height:22px;flex:none;color:#ffac73;margin-top:2px}
    strong{font-weight:680}
    .others{margin:0 3px 14px;font-size:14px;overflow-wrap:anywhere}
    .others b+b::before{content:", ";font-weight:400}
    .apk{background:linear-gradient(135deg,#272143,#121a30);color:#f3f1ff;border:1px solid #514975;border-radius:14px;padding:16px}
    .apk h4{display:flex;align-items:center;gap:10px;margin:0;font-size:17px;font-weight:650}
    .apk h4 svg{flex:none;color:#c7b8ff}
    .apk ol{border:0;margin:13px 0 0;padding:0;list-style:none;counter-reset:step}
    .apk li{counter-increment:step;position:relative;padding:0 0 0 32px;margin:0 0 12px}
    .apk li::before{content:counter(step);position:absolute;left:0;top:1px;width:22px;height:22px;border-radius:50%;background:#43396a;color:#e0d8ff;text-align:center;font:650 13px/22px system-ui}
    .apk p{padding-top:12px;margin:0;border-top:1px solid #7777a055;color:#c5f5eb}
    .releases{font-size:14px;color:inherit;text-underline-offset:3px;padding:8px 2px}
    .choices{display:flex;gap:4px;margin:0 0 14px;padding:4px;background:#8580ac20;border-radius:10px}
    .choices button{flex:1;font-size:14px;font-weight:600;padding:7px 3px;border-radius:7px}
    .choices [aria-pressed=true]{background:#c7b8ff;color:#211935}
    .film{border-radius:13px;position:relative;overflow:hidden;box-shadow:0 0 0 1px #8884b23d;background:#0b0d1b;color:white;isolation:isolate}
    canvas{display:block;width:100%;height:auto}
    .cover{position:absolute;inset:0;width:100%;display:flex;align-items:end;padding:0 0 6% 6.4%}
    .cover:focus-visible{outline:none}
    .cover:focus-visible .start{outline:2px solid #c5abff;outline-offset:3px}
    .film:fullscreen{display:flex;flex-direction:column;justify-content:center;background:#080915}
    .film:fullscreen canvas{height:calc(100% - 44px);object-fit:contain}
    .start{background:#f7f7ff;color:#171330;border-radius:99px;display:flex;gap:9px;align-items:center;padding:10px 18px;font-size:14px;font-weight:650;line-height:20px;box-shadow:0 3px 20px #07031f55;transition:transform .18s}
    .cover:hover .start{transform:translateY(-2px)}
    .time{opacity:.7;font-weight:500;font-variant-numeric:tabular-nums}
    .controls{display:flex;align-items:center;gap:8px;padding:4px 8px;background:#101327;font-size:13px;line-height:1;font-variant-numeric:tabular-nums}
    .controls button{display:grid;place-items:center;width:34px;height:36px;border-radius:7px;flex:none}
    .controls button:hover{background:#fff2}
    input{flex:1;min-width:45px;cursor:pointer;accent-color:#c2adff}
    .footer{margin-top:16px;display:flex;align-items:center;justify-content:space-between;gap:8px}
    .steps{font-size:14px;display:flex;align-items:center;gap:8px;font-weight:560;padding:8px 4px}
    .steps:hover{text-decoration:underline}
    .steps[aria-expanded=true] svg{transform:rotate(180deg)}
    .close{border-radius:9px;font-size:14px;font-weight:650;background:#c7b8ff;color:#211935;padding:9px 24px}
    .close:hover{background:#d6ccff}
    ol{margin:15px 2px 4px;padding:14px 8px 0 24px;border-top:1px solid #8580ac44}
    li{margin-bottom:7px;padding-left:5px}
    [hidden]{display:none!important}
    @media(max-width:520px){:host{font-size:14px}.notice{gap:8px;margin:0 0 14px}.notice svg{width:17px;height:17px}.cover{padding-bottom:3.5%}.start{padding:4px 10px;gap:6px;font-size:12px}.steps{font-size:13px}.close{padding:8px 16px}.controls{gap:3px;font-size:11px}}
    @media(prefers-reduced-motion:reduce){.start{transition:none}.cover:hover .start{transform:none}}
  </style>
  <div class="others" aria-live="polite" hidden>Also required by </div>
  <div role="alert" class="notice">
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 4a2.3 2.3 0 0 1 4 0l8 14a2.2 2.2 0 0 1-2 3H4a2.2 2.2 0 0 1-2-3Z"/><path d="M12 9v4m0 4v.1"/></svg>
    <div><strong>${warning.slice(0,6)}</strong>${warning.slice(6)}</div>
  </div>
  ${desktop && !localApk ? `
  <section class="apk">
    <h4><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 6v6m-3-3 3 3 3-3M8 21h8M12 17v4"/></svg>Update Lumiverse Desktop</h4>
    <ol>
      <li>Click the <b>Lumiverse icon</b> in the system tray, or in the menu bar on macOS. On Windows it may be behind the <b>^</b> arrow.</li>
      <li>Open <b>Desktop Updates</b> and choose <b>Check for Desktop Updates</b>.</li>
      <li>If an update is available, open <b>Desktop Updates</b> again and choose <b>Update to</b> the new version.</li>
      <li>Save your work, then select <b>Update and restart</b>. The server restarts for everyone.</li>
    </ol>
    <p>No update found? Set <b>Update Channel</b> to <b>Nightly</b> in the same menu and check again. If the menu says updates are unavailable, install the newest nightly from the releases page.</p>
  </section>
  <div class="footer">
    <a class="releases" href="https://github.com/prolix-oc/Lumiverse/releases?q=%22Lumiverse+Desktop%22" target="_blank" rel="noopener noreferrer">Official Desktop releases</a>
    <button class="close">Got it</button>
  </div>` : localApk ? `
  <section class="apk">
    <h4><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><rect x="5" y="1.5" width="14" height="21" rx="3"/><path d="M12 6v8m-3-3 3 3 3-3M11 19h2"/></svg>Update the Android app</h4>
    <ol>
      <li>Touch and hold with two fingers to open the app controls, or press <b>Back</b> on the first page.</li>
      <li>Tap <b>Check for app updates</b>.</li>
      <li>If an update is available, tap <b>View update</b>. Download the APK and install it over the existing app.</li>
    </ol>
    <p>Already up to date? Wait for the next nightly build. The app checks again when you open it.</p>
  </section>
  <div class="footer">
    <a class="releases" href="https://github.com/prolix-oc/Lumiverse-AndroidApp/releases" target="_blank" rel="noopener noreferrer">Official APK releases</a>
    <button class="close">Got it</button>
  </div>` : `
  <div class="choices" role="group" aria-label="Choose a guide" hidden>
    <button data-guide="update">Update Lumiverse</button>
    <button data-guide="switch">Switch to staging</button>
  </div>
  <div class="film">
    <canvas width="1280" height="720" role="img"></canvas>
    <button class="cover"><span class="start"><svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3 1l12 7-12 7z"/></svg><span>Play guide</span><span class="time"></span></span></button>
    <div class="controls" hidden>
      <button class="toggle" aria-label="Pause"><svg width="17" height="17" viewBox="0 0 16 16"><path fill="currentColor"/></svg></button>
      <input aria-label="Guide position in seconds" type="range" min="0" value="0" step=".05">
      <span class="clock"></span>
      <button class="full" aria-label="Full screen"><svg width="16" height="16" viewBox="0 0 16 16"><path stroke="currentColor" stroke-width="1.6" fill="none" d="M1 6V1h5M10 1h5v5M15 10v5h-5M6 15H1v-5"/></svg></button>
    </div>
  </div>
  <div class="footer">
    <button class="steps" aria-expanded="false" aria-controls="instructions"><svg width="16" height="16" viewBox="0 0 16 16"><path stroke="currentColor" fill="none" stroke-width="1.7" d="M3 6l5 5 5-5"/></svg>Written steps</button>
    <button class="close">Got it</button>
  </div>
  <ol id="instructions" hidden>
    <li>Sign in as the server owner or ask the owner to make the change. Open the drawer using the <b>sparkle tab</b> on the edge of the screen, on the right by default.</li>
    <li>Click the <b>Settings</b> gear at the bottom of the drawer sidebar. On phones, it’s at the right end of the top row.</li>
    <li>Scroll down the Settings tabs to <b>Operator</b>. On phones, swipe left across the tabs. Check <b>Branch</b> and make sure <b>Runner IPC</b> says <b>Connected</b>.</li>
    <li data-for="switch">If the branch is <b>main</b>, choose <b>Switch to staging</b> under <b>Server Controls</b>.</li>
    <li data-for="switch">Save your work and warn other users before confirming. The server will restart for everyone.</li>
    <li data-for="switch">After reconnecting, verify that <b>Branch</b> says <b>staging</b>.</li>
    <li data-for="update">Under <b>Server Controls</b>, choose <b>Check for Updates</b>. If an update is available, select <b>Apply Update</b>.</li>
    <li data-for="update">Save your work and warn other users. Select <b>Update &amp; Restart</b> to restart the server for everyone.</li>
    <li data-for="update">Wait for Lumiverse to reconnect and reopen the extension. If the warning persists or there is no update, ask for help on Discord.</li>
  </ol>`}`;
  pane.querySelector<HTMLButtonElement>(".close")!.onclick = () => modal.dismiss();
  const escape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !document.fullscreenElement) modal.dismiss();
  };
  root.addEventListener("keydown", escape);
  modal.onDismiss(() => root.removeEventListener("keydown", escape));
  root.tabIndex = -1;
  root.focus({preventScroll:true});
  if (!appHosted) setupPlayer(pane, modal, branch);
  return () => modal.dismiss();
}

// Desktop's built-in server has no runner, so the Operator update controls are disabled there.
// Android bundles the server too, but updates it with the APK.
export async function hasDesktopServer(): Promise<boolean> {
  try {
    const response = await fetch("/api/v1/system/info", { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return false;
    const info = await response.json() as {backend?: {distribution?: unknown}; os?: {platform?: unknown}} | null;
    return info?.backend?.distribution === "bundled" && info.os?.platform !== "android";
  } catch {
    return false;
  }
}

export function showFailure(host: Host, error?: string): () => void {
  const name = host.manifest.name;
  const modal = host.ui.showModal({ title: name + (error === undefined ? " · Not responding" : " · Failed to start"), width: 500, maxHeight: 640 });
  const pane = modal.root.attachShadow({mode:"open"});
  pane.innerHTML = `<style>
    :host{display:block;color:var(--lumiverse-text,#ebebf5);font:400 15px/1.55 "Segoe UI",system-ui,sans-serif}
    p{margin:3px 3px 12px;overflow-wrap:anywhere}
    pre{margin:0 3px 14px;padding:10px 12px;max-height:180px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:9px;background:#8580ac20;font:13px/1.5 ui-monospace,Consolas,monospace}
    .footer{display:flex;justify-content:flex-end}
    button{appearance:none;border:0;cursor:pointer;border-radius:9px;font:650 14px/1.55 "Segoe UI",system-ui,sans-serif;background:#c7b8ff;color:#211935;padding:9px 24px}
    button:focus-visible{outline:3px solid #9b87f3;outline-offset:3px}
    [hidden]{display:none}
  </style>
  <p role="alert"><strong>Error!</strong> <span></span></p>
  <pre hidden></pre>
  <p>Open the <b>Extensions</b> panel, select <b>Restart</b> on this extension, then reload this page. If it keeps failing, check for an extension update and report the error to its developer.</p>
  <div class="footer"><button>Got it</button></div>`;
  pane.querySelector("span")!.textContent = error === undefined
    ? name + " has not responded for a minute. It may have crashed, or the server may still be starting. This message closes if it recovers."
    : name + " crashed while starting, so its features are unavailable.";
  if (error) {
    const details = pane.querySelector("pre")!;
    details.textContent = error;
    details.hidden = false;
  }
  pane.querySelector("button")!.onclick = () => modal.dismiss();
  return () => modal.dismiss();
}

function setupPlayer(pane: ShadowRoot, modal: Modal, branch: unknown) {
  const film = pane.querySelector<HTMLElement>(".film")!;
  const canvas = pane.querySelector("canvas")!;
  const cover = pane.querySelector<HTMLButtonElement>(".cover")!;
  const controls = pane.querySelector<HTMLElement>(".controls")!;
  const toggle = pane.querySelector<HTMLButtonElement>(".toggle")!;
  const range = pane.querySelector("input")!;
  const clock = pane.querySelector<HTMLElement>(".clock")!;
  const full = pane.querySelector<HTMLButtonElement>(".full")!;
  const steps = pane.querySelector<HTMLButtonElement>(".steps")!;
  const list = pane.querySelector("ol")!;
  const choices = pane.querySelector<HTMLElement>(".choices")!;
  choices.hidden = branch === "main" || branch === "staging";
  let guide: Guide = branch === "main" ? "switch" : "update";
  let duration = durations[guide];
  let frame = 0, playing = false, position = 0, start = 0;
  function selectGuide(next: Guide) {
    play(false);
    guide = next;
    duration = durations[next];
    range.max = String(duration);
    cover.hidden = false;
    controls.hidden = true;
    const title = next === "switch" ? "Switch to staging" : "Update Lumiverse";
    cover.setAttribute("aria-label", "Play guide, " + title + ", " + duration + " seconds");
    canvas.setAttribute("aria-label", title + ". The written steps below describe the animation.");
    cover.querySelector(".time")!.textContent = "0:" + duration;
    choices.querySelectorAll("button").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.guide === next)));
    list.querySelectorAll("li[data-for]").forEach(item => { (item as HTMLElement).hidden = item.getAttribute("data-for") !== next; });
    render(0);
  }
  choices.querySelectorAll("button").forEach(button => {
    button.onclick = () => {
      const next = button.dataset.guide;
      if ((next === "update" || next === "switch") && guide !== next) selectGuide(next);
    };
  });
  function render(time: number) {
    position = Math.min(duration, time);
    drawGuide(canvas, position, guide);
    range.value = String(position);
    clock.textContent = "0:" + String(Math.floor(position)).padStart(2,"0") + " / 0:" + duration;
  }
  function tick(now: number) {
    if (!playing) return;
    render(Math.max(0, (now - start) / 1000));
    if (position >= duration) play(false);
    else frame = requestAnimationFrame(tick);
  }
  function play(run: boolean) {
    cancelAnimationFrame(frame);
    playing = run;
    toggle.setAttribute("aria-label", run ? "Pause" : position >= duration ? "Replay" : "Play");
    toggle.querySelector("path")!.setAttribute("d",run ? "M2 1h4v14H2zM10 1h4v14h-4z" : "M3 1l12 7-12 7z");
    if (!run) return;
    if (position >= duration) render(0);
    start = performance.now() - position * 1000;
    frame = requestAnimationFrame(tick);
  }
  cover.onclick = () => { cover.hidden = true; controls.hidden = false; play(true); toggle.focus({preventScroll:true}); };
  toggle.onclick = canvas.onclick = () => play(!playing);
  range.oninput = () => { render(range.valueAsNumber); play(playing && position < duration); };
  full.hidden = !document.fullscreenEnabled;
  full.onclick = () => {
    const action = document.fullscreenElement ? document.exitFullscreen() : film.requestFullscreen();
    void action.catch(() => { full.hidden = true; });
  };
  steps.onclick = () => {
    list.hidden = !list.hidden;
    steps.setAttribute("aria-expanded", String(!list.hidden));
    if (!list.hidden) list.scrollIntoView({block:"nearest"});
  };
  modal.onDismiss(() => play(false));
  selectGuide(guide);
}

export function checkHost<T extends Host>(host: T, mount: (ctx: T) => void | (() => void)): () => void {
  let state: "waiting" | "starting" | "ready" | "blocked" | "failed" | "closed" = "waiting";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let teardown: void | (() => void);
  // Spindle drains startup messages as soon as setup returns, including one-time notices.
  const pending: unknown[] = [];
  const listeners = new Set<(message: unknown) => void>();
  function fail(error: string) {
    state = "failed";
    pending.length = 0;
    listeners.clear();
    teardown = showFailure(host, error);
  }
  function deliver(raw: unknown) {
    for (const fn of [...listeners]) {
      try { fn(raw); } catch (err) { console.error("Extension message failed", err); }
    }
  }
  const off = host.onBackendMessage(raw => {
    if (state === "closed" || state === "blocked" || state === "failed") return;
    const reply = raw as {type?: string; supported?: boolean; branch?: unknown; error?: unknown} | null;
    if (reply?.type !== "lv_host_support") {
      if (state === "ready") deliver(raw);
      else {
        // Match the host's startup queue limit during a prolonged disconnect.
        if (pending.length === 100) pending.shift();
        pending.push(raw);
      }
      return;
    }
    if (state !== "waiting" || typeof reply.supported !== "boolean") return;
    clearTimeout(timer);
    teardown?.();
    teardown = undefined;
    if (!reply.supported) {
      state = "blocked";
      pending.length = 0;
      void hasDesktopServer().then(desktop => {
        if (state === "blocked") teardown = showUpdate(host, reply.branch, desktop);
      });
      return;
    }
    if (typeof reply.error === "string") {
      fail(reply.error);
      return;
    }
    state = "starting";
    const app = Object.create(host, {
      onBackendMessage: { value: (fn: (message: unknown) => void) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      } },
    }) as T;
    try {
      teardown = mount(app);
    } catch (err) {
      console.error("Extension failed to start", err);
      fail(err instanceof Error ? err.message : String(err));
      return;
    }
    for (const message of pending) deliver(message);
    pending.length = 0;
    state = "ready";
  });
  // During reconnect the first message may arrive before the worker starts.
  // Counting probes instead of elapsed time keeps a sleeping device from reporting a failure on wake.
  let probes = 0;
  function probe(delay: number) {
    if (state !== "waiting") return;
    if (++probes === 10) teardown = showFailure(host);
    timer = setTimeout(() => probe(Math.min(10000, delay * 2)), delay);
    host.sendToBackend({type: "lv_host_check"});
  }
  probe(750);
  return () => {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(timer);
    off();
    pending.length = 0;
    listeners.clear();
    teardown?.();
  };
}
