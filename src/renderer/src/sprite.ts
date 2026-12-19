/**
 * Icon sprite, injected at runtime.
 *
 * index.html carries the sprite inline (the main window is the hot path), but
 * Settings / Packages / About are separate documents — rather than paste the
 * same <defs> into three more HTML files, those windows call `ensureSprite()`
 * once and get the identical glyph set. In index.html the call is a no-op.
 */

const SPRITE = `		<svg class="sprite" aria-hidden="true" focusable="false">
			<defs>
				<symbol id="i-folder" viewBox="0 0 24 24"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></symbol>
				<symbol id="i-cube" viewBox="0 0 24 24"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></symbol>
				<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6L6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/></symbol>
				<symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 13.5A8 8 0 1 1 10.5 4a6.5 6.5 0 0 0 9.5 9.5z"/></symbol>
				<symbol id="i-gear" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.9 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/></symbol>
				<symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8v.4"/></symbol>
				<symbol id="i-import" viewBox="0 0 24 24"><path d="M12 3.8v9.4M8.6 10.2L12 13.6l3.4-3.4"/><path d="M4.6 15.4v2.1a2 2 0 0 0 2 2h10.8a2 2 0 0 0 2-2v-2.1"/></symbol>
				<symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
				<!-- Panel + chevron: one glyph for "hide/show this side panel". The
				     right-hand panel flips it in CSS (.ic-flip) so both sides share
				     one symbol and the chevron always points where the panel goes. -->
				<symbol id="i-panel" viewBox="0 0 24 24"><rect x="3.2" y="4.6" width="17.6" height="14.8" rx="2.1"/><path d="M9.4 4.9v14.2"/><path d="M6.7 9.9 5.2 12l1.5 2.1"/></symbol>
				<symbol id="i-arrow-right" viewBox="0 0 24 24"><path d="M4.5 12h15M13.6 6.1 19.5 12l-5.9 5.9"/></symbol>
				<symbol id="i-chevron-down" viewBox="0 0 24 24"><path d="M6 9.5 12 15.5 18 9.5"/></symbol>
				<symbol id="i-clip" viewBox="0 0 24 24"><path d="M15.9 7.4 8.7 14.6a2.5 2.5 0 0 0 3.5 3.5l7.4-7.4a4 4 0 0 0-5.7-5.7L5.4 13.5"/><path d="M4.9 15.6 4.4 16a3 3 0 0 0 4.2 4.2l.6-.5"/></symbol>
				<symbol id="i-arrow-up" viewBox="0 0 24 24"><path d="M12 19.5V5M6.2 10.8 12 5l5.8 5.8"/></symbol>
				<symbol id="i-bot" viewBox="0 0 24 24"><rect x="4.2" y="8.2" width="15.6" height="11" rx="3.2"/><path d="M12 4.8v3.4"/><circle cx="9.3" cy="13.2" r="1"/><circle cx="14.7" cy="13.2" r="1"/><path d="M9.6 16.4h4.8"/></symbol>
				<symbol id="i-code" viewBox="0 0 24 24"><path d="M9 7l-5 5 5 5"/><path d="M15 7l5 5-5 5"/></symbol>
		<symbol id="i-plug" viewBox="0 0 24 24"><path d="M9 3v6M15 3v6"/><path d="M6 9h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6z"/><path d="M12 18v3"/></symbol>
		<symbol id="i-mic" viewBox="0 0 24 24"><rect x="9" y="2.8" width="6" height="11.4" rx="3"/><path d="M6.4 11.6a5.6 5.6 0 0 0 11.2 0"/><path d="M12 17.2v3.6M9 20.8h6"/></symbol>
		<symbol id="i-message" viewBox="0 0 24 24"><path d="M20.8 11.4a8.6 8.6 0 0 1-12.6 7.5L3.6 20.4l1.5-4.5a8.6 8.6 0 1 1 15.7-4.5Z"/></symbol>
		<symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3.7 19 6.3v5.3c0 4.2-2.9 7.5-7 8.9-4.1-1.4-7-4.7-7-8.9V6.3z"/><path d="M9.3 12.1 11.3 14l3.5-3.6"/></symbol>
				<symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20.5 20.5l-4-4"/></symbol>
				<symbol id="i-command" viewBox="0 0 24 24"><path d="M9 6.5A2.5 2.5 0 1 0 6.5 9H17a2.5 2.5 0 1 0 2.5-2.5"/><path d="M9 6.5A2.5 2.5 0 1 1 11.5 9v6A2.5 2.5 0 1 0 9 17.5h6A2.5 2.5 0 1 0 12.5 15V9A2.5 2.5 0 1 1 15 6.5z"/></symbol>
			<symbol id="i-list" viewBox="0 0 24 24"><path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.6" cy="6.5" r="1.2"/><circle cx="4.6" cy="12" r="1.2"/><circle cx="4.6" cy="17.5" r="1.2"/></symbol>
		<symbol id="i-dot" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.6"/></symbol>
		<symbol id="i-fork" viewBox="0 0 24 24"><circle cx="7" cy="5.6" r="2.4"/><circle cx="7" cy="18.4" r="2.4"/><circle cx="17.4" cy="12" r="2.4"/><path d="M7 8v8M9.4 6.4c4 0 3.6 4.4 5.6 5.2"/></symbol>
		<symbol id="i-export" viewBox="0 0 24 24"><path d="M12 15.4V3.8M8.4 7.4 12 3.8l3.6 3.6"/><path d="M4.8 14v4.4a2 2 0 0 0 2 2h10.4a2 2 0 0 0 2-2V14"/></symbol>
		<symbol id="i-folder-open" viewBox="0 0 24 24"><path d="M3.5 17.5V7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1"/><path d="M3.6 17.4 6 11.3a2 2 0 0 1 1.9-1.3h11.3a1.4 1.4 0 0 1 1.3 1.9l-1.9 5.3a2 2 0 0 1-1.9 1.3H4.6a1.2 1.2 0 0 1-1-1.1Z"/></symbol>
		<symbol id="i-file" viewBox="0 0 24 24"><path d="M13.5 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.5z"/><path d="M13.5 3.5v5h5"/></symbol>
		<symbol id="i-file-code" viewBox="0 0 24 24"><path d="M13.5 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.5z"/><path d="M13.5 3.5v5h5"/><path d="m10.7 13.4-1.6 1.6 1.6 1.6M13.9 13.4l1.6 1.6-1.6 1.6"/></symbol>
		<symbol id="i-chev-right" viewBox="0 0 24 24"><path d="m9.5 5.5 6.5 6.5-6.5 6.5"/></symbol>
			<symbol id="i-at" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a2.5 2.5 0 0 0 5 0v-1a9 9 0 1 0-3.6 7.2"/></symbol>
			<symbol id="i-copy" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5.5A1.5 1.5 0 0 1 6.5 4H15"/></symbol>
			<symbol id="i-pencil" viewBox="0 0 24 24"><path d="M4 20h4L20 8a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M14.5 5.5 18.5 9.5"/></symbol>
			<symbol id="i-terminal" viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M7.5 9.5 10.5 12l-3 2.5M12.5 15h4"/></symbol>
			<symbol id="i-image" viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l4.5-4 3.5 3 3-2.5 4.5 4"/></symbol>
			<symbol id="i-check" viewBox="0 0 24 24"><path d="M4.8 12.6 9.6 17.4 19.4 7.2"/></symbol>
			<symbol id="i-x" viewBox="0 0 24 24"><path d="M6.2 6.2 17.8 17.8M17.8 6.2 6.2 17.8"/></symbol>
			<symbol id="i-keyboard" viewBox="0 0 24 24"><rect x="2.6" y="6.4" width="18.8" height="11.2" rx="2.4"/><path d="M6.6 10.4h.01M10 10.4h.01M13.4 10.4h.01M16.8 10.4h.01M6.6 13.8h.01M10 13.8h.01M13.4 13.8h.01M16.8 13.8h.01M8.6 16.6h6.8"/></symbol>
			<symbol id="i-lock" viewBox="0 0 24 24"><rect x="4.8" y="10.4" width="14.4" height="9.8" rx="2.4"/><path d="M8.4 10.4V8a3.6 3.6 0 0 1 7.2 0v2.4"/></symbol>
			<symbol id="i-bolt" viewBox="0 0 24 24"><path d="M13.6 2.8 5.4 13.6h5.3L10.2 21.2l8.2-10.8h-5.3z"/></symbol>
			<symbol id="i-dots" viewBox="0 0 24 24"><circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none"/></symbol><symbol id="i-pin" viewBox="0 0 24 24"><path d="M9 4.5h6l-.9 5.2 3 3.3V15H6.9v-2l3-3.3z"/><path d="M12 15v5"/></symbol><symbol id="i-trash" viewBox="0 0 24 24"><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/></symbol><symbol id="i-refresh" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 6.2"/><path d="M20 4.5V11h-6.5"/></symbol><symbol id="i-sparkle" viewBox="0 0 24 24"><path d="M12 3.2l1.9 5.1 5.1 1.9-5.1 1.9L12 17.2l-1.9-5.1L5 10.2l5.1-1.9z"/><path d="M18.4 15.6l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z"/></symbol>
			<symbol id="i-monitor" viewBox="0 0 24 24"><rect x="3" y="4.6" width="18" height="12.4" rx="2.4"/><path d="M9 20.4h6M12 17v3.4"/></symbol>
			<!-- A conversation that lives somewhere else: the session's box with an arrow
			     leaving it. Not the bubble local rows carry — the arrow is the point (this
			     one runs over there), and the monitor one level up already names the
			     machine. -->
			<symbol id="i-remote" viewBox="0 0 24 24"><path d="M11.6 4.4H6.4A3 3 0 0 0 3.4 7.4v9.2a3 3 0 0 0 3 3h9.2a3 3 0 0 0 3-3v-5.2"/><path d="M13.6 10.4 20.8 3.4M15.8 3.4h5v5"/></symbol>
			<symbol id="i-layers" viewBox="0 0 24 24"><path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 17.5l9 5 9-5"/></symbol>
		</defs>
		</svg>
`;

let injected = false;

/** Ensure the icon sprite exists in this document. */
export function ensureSprite(): void {
	if (injected || document.querySelector(".sprite")) {
		injected = true;
		return;
	}
	const host = document.createElement("div");
	host.innerHTML = SPRITE;
	const node = host.firstElementChild;
	if (node) document.body.prepend(node);
	injected = true;
}
