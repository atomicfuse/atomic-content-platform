import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { StatusBadge } from "../Badge";

afterEach(cleanup);

describe("StatusBadge", () => {
  it("shows a known site status with its colour", () => {
    render(<StatusBadge status="Live" />);
    expect(screen.getByText("Live").className).toContain("text-green-700");
  });

  it("does not crash on a status it does not know (trashed sites are 'deleted')", () => {
    render(<StatusBadge status="deleted" />);
    const badge = screen.getByText("Deleted");
    expect(badge.className).toContain("text-gray-700");
  });

  it("falls back to 'Unknown' for an empty status", () => {
    render(<StatusBadge status="" />);
    expect(screen.getByText("Unknown")).toBeTruthy();
  });
});
