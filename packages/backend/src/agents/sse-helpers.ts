import type { SSEEvent } from "./agent-flow.js";

export async function collectSSEEvents(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const event of generator) {
    events.push(event);
  }
  return events;
}

/**
 * Asserts that the event sequence contains the expected event types in order,
 * ignoring any event types not in the expected list (e.g. step_timing, step_progress).
 */
export function assertEventSequence(events: SSEEvent[], expected: string[]): void {
  const actual = events.map((e) => e.type);
  const filtered = actual.filter((t) => expected.includes(t));
  if (filtered.length !== expected.length) {
    throw new Error(
      `Event sequence mismatch: got [${actual.join(", ")}], expected [${expected.join(", ")}]`
    );
  }
  for (let i = 0; i < filtered.length; i++) {
    if (filtered[i] !== expected[i]) {
      throw new Error(
        `Event mismatch at index ${i}: got "${filtered[i]}", expected "${expected[i]}". Full actual: [${actual.join(", ")}]`
      );
    }
  }
}

export function filterEvents(events: SSEEvent[], type: SSEEvent["type"]): SSEEvent[] {
  return events.filter((e) => e.type === type);
}

export function findEvent(events: SSEEvent[], type: SSEEvent["type"]): SSEEvent | undefined {
  return events.find((e) => e.type === type);
}

export function getFullText(events: SSEEvent[]): string {
  return filterEvents(events, "text")
    .map((e) => e.content as string)
    .join("");
}

export function getToolCallResults(events: SSEEvent[]): Array<{
  tool_name: string;
  args: Record<string, unknown>;
  result: string;
  display?: string;
  rejection_reason?: string;
}> {
  return filterEvents(events, "tool_call_end").map((e) => {
    const r = e.result as any;
    return {
      tool_name: r.tool_name,
      args: r.args,
      result: r.result,
      display: r.display,
      rejection_reason: r.rejection_reason,
    };
  });
}
