// Authenticated native client metadata, bounded and independent of VRM files.
// Displayed models can exist before a matching server personality is created.
// Returned changes are checked against the displayed character key by the client.
function nativeAppearance(value) {
    if (value == null) return null;
    if (!value || typeof value !== 'object' ||
        !/^character:(?:prepared:[a-f0-9]{64}|scarlet)$/i.test(value.key || '') ||
        !Array.isArray(value.outfits) || value.outfits.length > 200) {
        throw Object.assign(new Error('Invalid native character appearance.'), { status: 400 });
    }
    const seen = new Set();
    const outfits = value.outfits.map(item => {
        if (!item || typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(item.id) || seen.has(item.id) ||
            typeof item.name !== 'string' || !item.name.trim() || item.name.length > 160) {
            throw Object.assign(new Error('Invalid native outfit list.'), { status: 400 });
        }
        seen.add(item.id);
        return { id: item.id, name: item.name.trim() };
    });
    if (!seen.has(value.activeOutfit)) throw Object.assign(new Error('Native active outfit is missing.'), { status: 400 });
    return { key: value.key, activeOutfit: value.activeOutfit, outfits };
}
module.exports = { nativeAppearance };
