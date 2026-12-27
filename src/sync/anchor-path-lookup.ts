/**
 * Lazy `NFC(lastPath) -> first anchor` lookup keyed by committed-envelope
 * identity. Anchors carry no path index of their own, so path-based facts used
 * to scan every anchor per call; the envelope is replaced as a whole, making
 * its identity the generation marker. First-match semantics match the former
 * `Object.values(...).find(...)`.
 */
export class AnchorPathLookup<T extends { lastPath: string }> {
  private envelope: unknown = null;
  private byPath = new Map<string, T>();

  constructor(
    private readonly anchorsOf: (envelope: unknown) => Record<string, T> | undefined,
  ) {}

  at(envelope: unknown, path: string): T | undefined {
    if (this.envelope !== envelope) {
      const byPath = new Map<string, T>();
      for (const anchor of Object.values(this.anchorsOf(envelope) ?? {})) {
        const key = anchor.lastPath.normalize("NFC");
        if (!byPath.has(key)) byPath.set(key, anchor);
      }
      this.envelope = envelope;
      this.byPath = byPath;
    }
    return this.byPath.get(path.normalize("NFC"));
  }

  reset(): void {
    this.envelope = null;
    this.byPath = new Map();
  }
}
