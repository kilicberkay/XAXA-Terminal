import { fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import Modal from "./Modal.svelte";
import { expectAccessibleNames, isModal } from "./test-utils";

const children = createRawSnippet(() => ({ render: () => `<p>İçerik <input aria-label="Alan" /></p>` }));
const footer = createRawSnippet(() => ({ render: () => `<button type="button">Tamam</button>` }));

const dialog = () => document.querySelector("dialog") as HTMLDialogElement;

describe("Modal", () => {
  it("kapalıyken içerik çizilmez ve dialog açılmaz", () => {
    render(Modal, { open: false, title: "Başlık", children });
    expect(dialog().open).toBe(false);
    expect(screen.queryByText(/İçerik/)).toBeNull();
  });

  it("açıkken modal olarak açılır; başlık, içerik ve alt kısım görünür; dialog başlıkla adlandırılır", () => {
    render(Modal, { open: true, title: "Profil", children, footer });
    expect(dialog().open).toBe(true);
    expect(isModal(dialog())).toBe(true);
    expect(dialog().getAttribute("aria-label")).toBe("Profil");
    expect(screen.getByRole("dialog", { name: "Profil" })).toBe(dialog());
    expect(screen.getByRole("heading", { name: "Profil" })).toBeTruthy();
    expect(screen.getByText(/İçerik/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Tamam" })).toBeTruthy();
    expectAccessibleNames(document.body);
  });

  it("Kapat düğmesi kapatır ve onclose çağrılır", async () => {
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onclose });
    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/İçerik/)).toBeNull();
  });

  it("Esc ile kapanır ve onclose çağrılır", async () => {
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onclose });
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("open prop'u false olunca kapanır, true olunca yeniden açılır", async () => {
    const { rerender } = render(Modal, { open: true, title: "X", children });
    await rerender({ open: false });
    expect(dialog().open).toBe(false);
    await rerender({ open: true });
    expect(dialog().open).toBe(true);
    expect(screen.getByText(/İçerik/)).toBeTruthy();
  });

  it("alt kısım verilmezse çizilmez", () => {
    render(Modal, { open: true, title: "X", children });
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("flush=true iken gövde kabında p-4 olmaz", () => {
    const { rerender } = render(Modal, { open: true, title: "X", children });
    const body = () => screen.getByText(/İçerik/).parentElement!;
    expect(body().classList.contains("p-4")).toBe(true);
    rerender({ open: true, title: "X", flush: true, children });
    expect(body().classList.contains("p-4")).toBe(false);
  });

  it("onBeforeClose false dönerse Kapat düğmesi ve Esc kapanmayı engeller", async () => {
    let allow = false;
    const onBeforeClose = vi.fn(() => allow);
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onBeforeClose, onclose });

    await fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
    await tick();
    expect(dialog().open).toBe(true);
    expect(onclose).not.toHaveBeenCalled();

    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(true);
    expect(onclose).not.toHaveBeenCalled();

    allow = true;
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
