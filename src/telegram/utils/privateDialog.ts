/** Bot API user dialog IDs are positive; groups and channels are negative. */
export function isPrivateDialogId(id: number | null | undefined): id is number {
	return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}
