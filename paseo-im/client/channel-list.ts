import type { ChannelSpec, FieldSpec } from "../shared/channels.ts";

export interface ChannelListEntry {
  channel: string;
  connections: readonly unknown[];
}

/** Total connection count and number of channels that have at least one connection. */
export function summarizeConnections(channels: readonly ChannelListEntry[]): { connections: number; channels: number } {
  let connections = 0;
  let channelsWithConnections = 0;
  for (const entry of channels) {
    if (entry.connections.length > 0) {
      connections += entry.connections.length;
      channelsWithConnections += 1;
    }
  }
  return { connections, channels: channelsWithConnections };
}

/** Connected channels first, remaining channels keep registry order. */
export function orderChannelsByConnection<T extends Pick<ChannelSpec, "id">>(
  specs: readonly T[],
  channels: readonly ChannelListEntry[],
): T[] {
  const connected = new Set(channels.filter((entry) => entry.connections.length > 0).map((entry) => entry.channel));
  return [...specs.filter((spec) => connected.has(spec.id)), ...specs.filter((spec) => !connected.has(spec.id))];
}

export function missingRequiredFields(
  spec: Pick<ChannelSpec, "fields">,
  values: Record<string, string | undefined>,
): FieldSpec[] {
  return spec.fields.filter((field) => field.required && !(values[field.key] ?? "").trim());
}
