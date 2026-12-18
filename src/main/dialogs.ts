/**
 * Bridges the SDK's PlusUIDialogHandlers (used by extensions such as ask_user)
 * to modal dialogs in the renderer. Requests are serialized per tab and wait
 * indefinitely for the user's answer; they resolve as cancelled only when
 * their tab closes.
 */

import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import type { AskQuestionAnswer, PlanReviewDialogChoice, PlusUIDialogHandlers } from "@roam-agent/roam-sdk";
import { IPC, type DialogKind, type DialogRequestDTO } from "../shared/ipc-types.ts";
import { selectFitsPicker } from "../shared/panels.ts";
import { t } from "../shared/i18n/index.ts";

interface PendingDialog {
	tabId: string;
	resolve: (value: unknown) => void;
}

export class DialogBridge {
	private pending = new Map<string, PendingDialog>();
	/** Tail of the per-tab serialization chain. */
	private tabChains = new Map<string, Promise<void>>();

	constructor(
		private getWebContents: (tabId: string) => WebContents | undefined,
		/** Consume a notice that a panel card can render instead (see panels.ts). */
		private onNotify?: (tabId: string, message: string, type: string) => boolean,
		/**
		 * Answer a `ui.select` with an inline picker card when the host can render
		 * one (see panels.ts); returning nothing falls back to the modal.
		 */
		private onSelect?: (tabId: string, title: string, options: readonly string[]) => Promise<string | undefined>,
		/**
		 * Paint the plan review inline when the host can render one (see panels.ts);
		 * returning nothing falls back to the modal dialog.
		 */
		private onPlanReview?: (tabId: string, plan: string) => Promise<string | undefined>,
	) {}

	/** Run one question at a time per tab: extensions ask several in sequence. */
	private serialize<T>(tabId: string, run: () => Promise<T>): Promise<T> {
		const chain = this.tabChains.get(tabId) ?? Promise.resolve();
		const next = chain.then(run, run);
		this.tabChains.set(tabId, next.then(() => undefined, () => undefined));
		return next;
	}

	private enqueue<T>(tabId: string, kind: DialogKind, params: Omit<DialogRequestDTO, "tabId" | "requestId" | "kind">): Promise<T> {
		return this.serialize(tabId, async () => {
			const webContents = this.getWebContents(tabId);
			if (!webContents || webContents.isDestroyed()) return undefined as T;

			const requestId = randomUUID();
			const request: DialogRequestDTO = { tabId, requestId, kind, ...params };

			const result = new Promise<T>((resolve) => {
				this.pending.set(requestId, { tabId, resolve: resolve as (value: unknown) => void });
			});

			webContents.send(IPC.push.dialogRequest, request);
			return result;
		});
	}

	handlersFor(tabId: string): PlusUIDialogHandlers {
		return {
			select: (title, options) => {
				const webContents = this.getWebContents(tabId);
				// A picker is a list card, not a modal: it sits in the transcript like
				// the command that raised it and stays as the record of the answer.
				// A select with a free-text escape stays modal (selectFitsPicker).
				if (this.onSelect && selectFitsPicker(options) && webContents && !webContents.isDestroyed()) {
					const inline = this.onSelect;
					return this.serialize(tabId, () => inline(tabId, title, options));
				}
				return this.enqueue<string | undefined>(tabId, "select", { title, options });
			},
			confirm: async (title, message) => {
				const answer = await this.enqueue<boolean | undefined>(tabId, "confirm", { title, message });
				return answer === true;
			},
			input: (title, placeholder) => this.enqueue<string | undefined>(tabId, "input", { title, placeholder }),
			// ask_user's question card: the rows keep their descriptions and the card
			// shows which question of the call this is, so a question worth reading
			// reads like one instead of a list of labels.
			askQuestion: (question) =>
				this.enqueue<AskQuestionAnswer | undefined>(tabId, "select", {
					title: question.question,
					question: {
						header: question.header,
						index: question.index,
						total: question.total,
						multiSelect: question.multiSelect,
						options: question.options.map((option) => ({ label: option.label, description: option.description })),
					},
				}),
			editor: (title, prefill) => this.enqueue<string | undefined>(tabId, "editor", { title, prefill }),
			planReview: (plan) => {
				const webContents = this.getWebContents(tabId);
				// The plan is the answer's context, not a modal interruption: it renders
				// as a card in the transcript with the choices as footer buttons.
				if (this.onPlanReview && webContents && !webContents.isDestroyed()) {
					const inline = this.onPlanReview;
					return this.serialize(tabId, () => inline(tabId, plan)) as Promise<PlanReviewDialogChoice | undefined>;
				}
				return this.enqueue<PlanReviewDialogChoice | undefined>(tabId, "planReview", {
					title: t("panel.plan.title"),
					plan,
				});
			},
			notify: (message, type) => {
				if (this.onNotify?.(tabId, message, type ?? "info")) return;
				const webContents = this.getWebContents(tabId);
				if (webContents && !webContents.isDestroyed()) {
					webContents.send(IPC.push.dialogNotify, { message, type });
				}
			},
		};
	}

	/** Called from the renderer's dialog:respond handler. */
	respond(requestId: string, value: unknown): void {
		const dialog = this.pending.get(requestId);
		if (!dialog) return;
		this.pending.delete(requestId);
		dialog.resolve(value);
	}

	/** Resolve every pending dialog for a tab as cancelled (tab closed). */
	cancelForTab(tabId: string): void {
		for (const [requestId, dialog] of this.pending) {
			if (dialog.tabId !== tabId) continue;
			this.pending.delete(requestId);
			dialog.resolve(undefined);
		}
		this.tabChains.delete(tabId);
	}
}
