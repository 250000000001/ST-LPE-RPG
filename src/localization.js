const utf8 = new TextEncoder();
const windows1252 = new TextDecoder('windows-1252');

export function createLegacyAliasMap(entries) {
    const aliases = new Map(entries);
    for (const [name, id] of entries) {
        // Some legacy labels were saved with UTF-8 bytes decoded as Windows-1252.
        const misdecoded = windows1252.decode(utf8.encode(name)).trim().toLowerCase();
        if (misdecoded !== name) aliases.set(misdecoded, id);
    }
    return aliases;
}
