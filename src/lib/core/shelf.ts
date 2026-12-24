// What is too big for localStorage, such as pictures, kept in this browser by key.
const STORE = 'items';

let opened: Promise<IDBDatabase> | undefined;

const open = () =>
	new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open('citynista', 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});

// A full disk only shows once the browser commits, so wait for that.
async function run<T>(
	mode: IDBTransactionMode,
	ask: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const transaction = (await (opened ??= open())).transaction(STORE, mode);
	const request = ask(transaction.objectStore(STORE));
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve(request.result);
		transaction.onabort = () => reject(transaction.error);
	});
}

// Whether it was kept: the disk can be full, or storage switched off.
export const shelve = (key: string, value: unknown) =>
	run('readwrite', (store) => store.put(value, key)).then(
		() => true,
		() => false
	);

export const unshelve = <T>(key: string): Promise<T | null> =>
	run<T | undefined>('readonly', (store) => store.get(key)).then(
		(value) => value ?? null,
		() => null
	);

// Best-effort: what is left behind only takes up room.
const discard = (key: string) => run('readwrite', (store) => store.delete(key)).catch(() => {});

const DAY = 24 * 60 * 60 * 1000;

// Throw out the images no saved city holds any more. One added today may still
// be in a city that has yet to be saved.
export async function sweepImages(held: (key: string) => boolean) {
	const keys = await run('readonly', (store) => store.getAllKeys()).catch(() => []);
	for (const key of keys.map(String)) {
		const [, added] = key.match(/^image:(\d+)-/) ?? [];
		if (added && Date.now() - Number(added) > DAY && !held(key)) await discard(key);
	}
}
