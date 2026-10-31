import { useRef, useState } from 'react';
import UploadField from './settings/UploadField';

export default function AppearanceCard({ name, imageUrl, selected, disabled = false, selectDisabled = false,
    onSelect, onUpload, onRename, onRemove, removeDisabled = false, removeReason, removeMessage, onError }) {
    const [renaming, setRenaming] = useState(false);
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    const busy = disabled || pending;
    async function perform(task) {
        if (disabled || pendingRef.current) return false;
        pendingRef.current = true; setPending(true);
        try { return await task() !== false; }
        catch (error) { onError?.(error.message); return false; }
        finally { pendingRef.current = false; setPending(false); }
    }
    async function rename(event) {
        event.preventDefault();
        const input = event.currentTarget.elements.outfitName;
        const value = input.value.trim();
        input.setCustomValidity(value ? '' : 'Enter an outfit name.');
        if (!input.reportValidity()) return;
        if (await perform(() => onRename(value))) setRenaming(false);
    }
    return <article className={`appearance-card${selected ? ' selected' : ''}`}>
        <UploadField label={`${name} image`} hideLabel accept=".png,.jpg,.jpeg,.webp" className="appearance-preview"
            disabled={busy || !onUpload} onUpload={onUpload} onError={onError}>
            {imageUrl ? <img src={imageUrl} alt={name} loading="lazy" /> : <span className="appearance-placeholder">👤</span>}
            {onUpload && <span className="appearance-image-hint">{imageUrl ? 'Change image' : '+ Add image'}</span>}
        </UploadField>
        <button type="button" className="appearance-choice" disabled={busy || selectDisabled} aria-pressed={selected}
            onClick={onSelect} title={name}>
            <span>{name}</span>{selected && <span className="appearance-selected">Selected</span>}
        </button>
        {renaming ? <form className="appearance-rename" onSubmit={rename}>
            <input name="outfitName" className="settings-select" aria-label={`Name for ${name}`} defaultValue={name}
                required maxLength={80} autoFocus disabled={busy} onInput={event => event.target.setCustomValidity('')} />
            <div className="appearance-actions">
                <button type="submit" disabled={busy}>Save</button>
                <button type="button" disabled={busy} onClick={() => setRenaming(false)}>Cancel</button>
            </div>
        </form> : <div className="appearance-actions">
            {onRename && <button type="button" disabled={busy} aria-label={`Rename ${name}`} onClick={() => setRenaming(true)}>Rename</button>}
            {onRemove && <button type="button" disabled={busy || removeDisabled} aria-label={`Remove ${name}`}
                title={removeReason || `Remove ${name}`} onClick={() => {
                    if (window.confirm(removeMessage || `Remove "${name}"?`)) perform(onRemove);
                }}>Remove</button>}
        </div>}
    </article>;
}
