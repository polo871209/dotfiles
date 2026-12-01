import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** The arguments of an `edit` or `write` tool call, which name the file they change. */
export const PathArguments = Type.Object({ path: Type.String({ minLength: 1 }) });

export const isCustom = <T>(entry: SessionEntry, customType: string): entry is CustomEntry<T> =>
  entry.type === "custom" && entry.customType === customType;

export const customEntries = <T>(
  entries: readonly SessionEntry[],
  customType: string,
): CustomEntry<T>[] =>
  entries.filter((entry): entry is CustomEntry<T> => isCustom<T>(entry, customType));
