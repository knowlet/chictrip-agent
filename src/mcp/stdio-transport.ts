import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// Per newline-delimited message, including that message's terminating newline,
// not per read() chunk. Fragments are kept and joined once when the message is
// read. A chunk may finish one in-limit message and begin the next. An
// oversized line stops further reads but leaves the stdin error listener in
// place. Pending client responses, including an open approval form, are
// rejected before any later bytes in that chunk are dispatched, so a matching
// confirmation there cannot authorize a write. Calls that do not need a client
// response still finish and reply before the transport closes. A peer that
// keeps stdout open but stops reading does not hold that close past the
// overflow grace period. Forced shutdown cancels a blocked stdout write and,
// for the standalone process, exits so that write cannot keep the server alive.
// This stays above the SDK's 10 MiB default so large multilingual itineraries
// fit, and it is a byte budget, not a process memory ceiling.
export const STDIO_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export function createChicTripStdioTransport(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): StdioServerTransport {
  return new StdioServerTransport(input, output, {
    maxBufferSize: STDIO_MAX_BUFFER_BYTES,
  });
}
