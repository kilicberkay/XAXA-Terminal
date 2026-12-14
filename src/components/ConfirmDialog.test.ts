import { fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import ConfirmDialog from "./ConfirmDialog.svelte";
import { expectAccessibleNames } from "./test-utils";

const children = createRawSnippet(() => ({ render: () => `<p>This cannot be undone.</p>` }));

describe("ConfirmDialog", () => {
  it("is described by its body and starts on Cancel", () => {
    render(ConfirmDialog, { open: true, title: "Delete", action: "Delete it", onconfirm: () => {}, children });
    const dlg = screen.getByRole("dialog", { name: "Delete" });
    expect(document.getElementById(dlg.getAttribute("aria-describedby") ?? "")?.textContent).toBe("This cannot be undone.");
    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("autofocus")).toBe(true);
    expectAccessibleNames(document.body);
  });

  it("Cancel closes without confirming; the action button calls onconfirm", async () => {
    const onconfirm = vi.fn();
    const onclose = vi.fn();
    render(ConfirmDialog, { open: true, title: "Delete", action: "Delete it", onconfirm, onclose, children });
    await fireEvent.click(screen.getByRole("button", { name: "Delete it" }));
    expect(onconfirm).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await tick();
    expect((document.querySelector("dialog") as HTMLDialogElement).open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(onconfirm).toHaveBeenCalledTimes(1);
  });

  it("the confirm button is a danger button unless variant is primary", () => {
    render(ConfirmDialog, { open: true, title: "Delete", action: "Delete it", onconfirm: () => {}, children });
    expect(screen.getByRole("button", { name: "Delete it" }).className).toContain("btn-danger");
    document.body.innerHTML = "";
    render(ConfirmDialog, { open: true, title: "Restore", action: "Restore it", variant: "primary", onconfirm: () => {}, children });
    const btn = screen.getByRole("button", { name: "Restore it" });
    expect(btn.className).toContain("btn-primary");
    expect(btn.className).not.toContain("btn-danger");
  });
});
