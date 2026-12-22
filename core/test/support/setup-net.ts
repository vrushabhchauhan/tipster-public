// vitest setupFiles entry: runs before every test file, in the worker that runs it.
// No test can reach the network:
// - socket-guard.ts blocks raw sockets (net, tls) and DNS for the whole process.
// - net.ts makes an undici MockAgent the global dispatcher, so every undici and
//   global fetch request that no interceptor matches fails with LIVE_CALL_BLOCKED.
import "./socket-guard.js";
import { installTestNetGuard } from "./net.js";

installTestNetGuard();
