/**
 * TodoStrip: the pinned task glance above the composer — a read-only view of
 * the active tab's task list (agent-managed via TaskCreate/TaskUpdate).
 *
 * Prototype shape: a one-line strip (list glyph · "Tasks" · the task in
 * progress · "done/total" · chevron) that unfolds into the full list on
 * click. The strip reports, the panel explains; neither edits — checking a
 * task off is the agent's job, so there are no hit targets inside the rows.
 */

import type { TaskDTO } from "../../shared/ipc-types.ts";
import { onLocaleChange, t } from "../../shared/i18n/index.ts";
import { icon } from "./icons.ts";
import { store } from "./store.ts";

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const TICK: Record<TaskDTO["status"], string> = {
	pending: "",
	in_progress: "•",
	completed: "✓",
};

export class TodoStrip {
	private readonly el: HTMLElement;
	private readonly strip: HTMLElement;
	private readonly now: HTMLElement;
	private readonly count: HTMLElement;
	private readonly chev: SVGSVGElement;
	private readonly expand: HTMLElement;
	private open = false;

	constructor(root: HTMLElement) {
		this.el = el("div", "todo-block todo-hidden");

		this.strip = el("div", "todo-strip");
		this.strip.setAttribute("role", "button");
		this.strip.tabIndex = 0;
		this.now = el("span", "ts-now");
		this.count = el("span", "ts-count");
		this.chev = icon("chevron-down", "sm");
		this.chev.classList.add("ts-chev");
		const label = el("span", "ts-label", t("todo.title"));
		this.strip.append(icon("list", "sm"), label, this.now, this.count, this.chev);
		// Built once with the strip, so a language switch re-labels it in place.
		onLocaleChange(() => {
			label.textContent = t("todo.title");
		});

		this.expand = el("div", "todo-expand");
		this.expand.hidden = true;

		this.strip.addEventListener("click", () => this.toggle());
		this.strip.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			this.toggle();
		});

		this.el.append(this.strip, this.expand);
		// Paint the folded state now so the first sync only has to change text.
		this.setOpen(false);
		// Above the attachment chips and the action band, inside #composer.
		root.insertBefore(this.el, root.querySelector(".composer-attachments") ?? root.firstChild);
	}

	/** Reflect the active tab's task list (call on "tasks"/"active" events). */
	sync(): void {
		const active = store.active;
		const tasks = active?.tasks ?? [];
		if (!active || tasks.length === 0) {
			this.el.classList.add("todo-hidden");
			this.strip.replaceChildren();
			this.expand.replaceChildren();
			return;
		}
		this.el.classList.remove("todo-hidden");
		this.paint(tasks);
	}

	private toggle(): void {
		this.setOpen(!this.open);
	}

	private setOpen(open: boolean): void {
		this.open = open;
		this.expand.hidden = !open;
		this.strip.classList.toggle("open", open);
		this.strip.setAttribute("aria-expanded", String(open));
	}

	/**
	 * One strip line + one row per task. The header names the work in flight:
	 * the first `in_progress` task, else the first pending one (the queue's
	 * next stop), else the last completed one so a finished list still says
	 * what finished.
	 */
	private paint(tasks: TaskDTO[]): void {
		const done = tasks.filter((task) => task.status === "completed").length;
		const focus: TaskDTO =
			tasks.find((task) => task.status === "in_progress") ??
			tasks.find((task) => task.status === "pending") ??
			tasks[tasks.length - 1]!;
		this.now.textContent = focus.activeForm ?? focus.subject;
		this.now.title = this.now.textContent;
		this.count.textContent = `${done}/${tasks.length}`;
		this.strip.setAttribute("aria-label", t("todo.aria", { done, total: tasks.length, focus: this.now.textContent ?? "" }));

		this.strip.replaceChildren(
			icon("list", "sm"),
			el("span", "ts-label", t("todo.title")),
			this.now,
			this.count,
			this.chev,
		);
		this.expand.replaceChildren(...tasks.map((task) => this.line(task)));
	}

	/** `tick · subject · #id (owner)` — the SDK's formatTaskLine, minus the
	 *  bracketed status word the tick already carries. */
	private line(task: TaskDTO): HTMLElement {
		const line = el("div", `todo-item todo-${task.status}`);
		line.append(el("span", "tick", TICK[task.status]));
		line.append(el("span", "todo-subject", task.activeForm ?? task.subject));
		line.append(el("span", "sp"));
		// The id is noise on a list this short; only an owner or a dependency
		// says something the subject does not.
		const meta: string[] = [];
		if (task.owner) meta.push(task.owner);
		if (task.blockedBy.length > 0) meta.push(t("todo.blockedBy", { ids: task.blockedBy.map((id) => `#${id}`).join(", ") }));
		if (meta.length > 0) line.append(el("span", "todo-meta", meta.join(" · ")));
		return line;
	}
}