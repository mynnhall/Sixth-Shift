# Sixth Shift room service

Server release 1.0.0 for the Sixth Shift 0.11.1 game family. Use Node 22 or later for the WebSocket tests. There are no runtime dependencies.

- Run `node test.js` locally with ports 28989 and 28990 free. It spins up its own relay and mock provider.
- Start with `node server.js`. The web service reads PORT and serves GET /health. Require HTTP 200, service sixth-shift-rooms and v1.
- Room codes are local to one process. Keep one instance per region. Never route an active room to another process. LAN discovery is independent.
- Feedback uses POST /feedback. Keep RESEND_KEY, FEEDBACK_TO and FEEDBACK_FROM in the hosting environment. Configure only the primary region for feedback. Provider acceptance does not establish inbox delivery.
- Run `node verify.cjs --live` to check the primary. Only add `--send` for an authorized real email test.

## Release policy

Keep changes on a branch, run local tests, then fast-forward main for deployment. Record a release branch at the verified commit. Keep the previous revision for rollback. Never commit game source, player data, credentials or provider responses here.

The previous signalling server is preserved on archive/pre-rooms-6bf2297. It cannot serve current binary room traffic.
