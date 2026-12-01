type WriteCallback = (error?: Error | null) => void;

/** Rewrites each string chunk written to stdout, for terminal output that pi offers no hook for. */
export function rewriteStdout(rewrite: (chunk: string) => string): void {
  const write = process.stdout.write.bind(process.stdout);

  const rewritten = (chunk: string | Uint8Array) =>
    chunk instanceof Uint8Array ? chunk : rewrite(chunk);

  process.stdout.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ) =>
    encodingOrCallback instanceof Function
      ? write(rewritten(chunk), encodingOrCallback)
      : write(rewritten(chunk), encodingOrCallback, callback);
}
