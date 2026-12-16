export interface FleetRect { x: number; y: number; width: number; height: number }

export interface FleetLayout {
	width: number;
	rows: number;
	bodyHeight: number;
	roster: FleetRect;
	output: FleetRect;
	rosterRows: { key: string; index: number; subtitle: boolean }[];
}

/** Coordinates are overlay-local, matching Pi's normalized input contract. */
export function fleetLayout<T extends { key: string }>(
	width: number, rows: number, selected: number, items: readonly T[], hasSubtitle?: (item: T) => boolean,
): FleetLayout | undefined {
	if (width < 36) return undefined;
	const bodyHeight = Math.max(2, Math.floor(rows * 0.85) - 6);
	const rosterWidth = Math.max(22, Math.min(46, Math.floor((width - 3) * 0.38)));
	// Scroll in whole items. Both lines of a live child are one mouse target.
	const height = (item: T) => hasSubtitle?.(item) ? 2 : 1;
	let start = Math.max(0, Math.min(selected, items.length - 1));
	let remaining = bodyHeight - (items.length ? height(items[start]!) : 0);
	while (start > 0) {
		remaining -= height(items[start - 1]!);
		if (remaining < 0) break;
		start--;
	}
	const rosterRows: FleetLayout["rosterRows"] = [];
	for (let index = start; index < items.length; index++) {
		const item = items[index]!;
		const lines = height(item);
		if (rosterRows.length + lines > bodyHeight) break;
		rosterRows.push({ key: item.key, index, subtitle: false });
		if (lines === 2) rosterRows.push({ key: item.key, index, subtitle: true });
	}
	return {
		width, rows, bodyHeight,
		roster: { x: 1, y: 3, width: rosterWidth, height: bodyHeight },
		output: { x: rosterWidth + 2, y: 3, width: Math.max(1, width - rosterWidth - 3), height: bodyHeight },
		rosterRows,
	};
}

export function fleetContains(rect: FleetRect, x: number, y: number): boolean {
	return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}
