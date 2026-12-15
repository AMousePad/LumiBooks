declare const spindle: import("lumiverse-spindle-types").SpindleAPI;

// Only the worker receives the account-scoped RPC capability.
const supported = (spindle.host?.capabilities?.["account-scoped-rpc-pool-v1"] ?? 0) >= 1;
let branch: "main" | "staging" | null = null;
if (supported) await import("./backend");
else {
  // Branch metadata only selects the guide. A stalled lookup must not block the warning.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reported = await Promise.race([
      spindle.version.getBranch(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1000); }),
    ]);
    if (reported === "main" || reported === "staging") branch = reported;
  } catch {
    // Some installations cannot report a branch.
  } finally {
    clearTimeout(timer);
  }
  spindle.log.error(branch === "main"
    ? "Error! Please update your Lumiverse build. If you are up to date but still getting this error, you are on the wrong branch! Please switch to the staging branch of Lumiverse. You can do this in your operator settings menu. See the discord for help."
    : branch === "staging"
      ? "Error! Please update your Lumiverse staging build in Settings > Operator > Check for Updates."
      : "Error! Please update Lumiverse. The branch could not be identified as main or staging.");
}

spindle.onFrontendMessage((raw, userId, session) => {
  if (!userId || (raw as { type?: unknown } | null)?.type !== "lv_host_check") return;
  spindle.sendToFrontend({ type: "lv_host_support", supported, ...(!supported && { branch }) }, userId, session ? { frontendSessionId: session } : undefined);
});

export {};
