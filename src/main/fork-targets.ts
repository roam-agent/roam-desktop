/**
 * Which user messages the fork/rewind picker may offer.
 *
 * The SDK's `getUserMessagesForForking()` walks every entry the transcript file
 * holds. A rewind does not delete entries — it moves the leaf — so right after a
 * rewind the raw list still names the prompt that was just dropped. A row for a
 * message the transcript no longer shows is a false handle: picking it branches
 * from a point the conversation is not at, and the card promises "this message
 * comes back to the composer" for something already out of the context.
 *
 * So the picker's rows are the raw list intersected with the live branch under
 * the current leaf — the same entries the transcript renders.
 *
 * A fork needs no such filter of its own (it writes the branch to a new file, so
 * the file and the branch agree), which is why one rule covers both pickers.
 */
export function onLiveBranch<T extends { entryId: string }>(targets: T[], branchEntryIds: Iterable<string>): T[] {
	const live = new Set(branchEntryIds);
	return targets.filter((target) => live.has(target.entryId));
}