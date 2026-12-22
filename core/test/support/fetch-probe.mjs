// Preload for the bundle network-guard test. `node --import <this file> bundle.mjs`
// waits until the server has installed its BlockingDispatcher, then calls Node's
// global fetch once and writes one line to stderr: `FETCH_PROBE <result>`.
// If the guard does not appear within FETCH_PROBE_WAIT_MS (default 5000 ms), it writes `FETCH_PROBE NO_GUARD` and
// makes no call. The target is TEST-NET-1 (RFC 5737), where no host answers.
const DISPATCHER = Symbol.for("undici.globalDispatcher.2");
const deadline = Date.now() + (Number(process.env.FETCH_PROBE_WAIT_MS) || 5000);

function guardInstalled() {
  const dispatcher = globalThis[DISPATCHER];
  return /^BlockingDispatcher/.test(dispatcher?.constructor?.name ?? "");
}

async function probe() {
  try {
    await fetch("http://192.0.2.1:8080/probe", { signal: AbortSignal.timeout(2000) });
    return "REACHED";
  } catch (error) {
    return error?.cause?.code ?? error?.name ?? "unknown";
  }
}

const timer = setInterval(() => {
  if (guardInstalled()) {
    clearInterval(timer);
    void probe().then((result) => process.stderr.write(`FETCH_PROBE ${result}\n`));
  } else if (Date.now() > deadline) {
    clearInterval(timer);
    process.stderr.write("FETCH_PROBE NO_GUARD\n");
  }
}, 20);
// Do not keep the process alive for the probe alone.
timer.unref();
