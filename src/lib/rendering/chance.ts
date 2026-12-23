// A repeatable number from 0 to 1 for a spot on the map.
export function chance(x: number, y: number, salt: number) {
	let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(salt, 2147483647);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

// The same, for anything that keeps its name as it is edited.
export function nameChance(name: string, salt: number) {
	let h = salt;
	for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
	return chance(h, h >>> 7, salt);
}
