export class ToolPolicy {
  private readonly disabled: Set<string>;
  private readonly allowed: Set<string>;

  constructor(disabledRaw: string, allowedRaw: string) {
    this.disabled = parseList(disabledRaw);
    this.allowed = parseList(allowedRaw);
  }

  isAllowed(toolName: string): boolean {
    if (this.disabled.has(toolName)) return false;
    return this.allowed.size === 0 || this.allowed.has(toolName);
  }

  filterTools<T extends { name: string }>(tools: T[]): T[] {
    return tools.filter((tool) => this.isAllowed(tool.name));
  }
}

function parseList(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}
