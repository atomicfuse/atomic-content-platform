import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";

const { useSessionMock, signOutMock, pathnameMock } = vi.hoisted(() => ({
  useSessionMock: vi.fn(),
  signOutMock: vi.fn(),
  pathnameMock: vi.fn(() => "/sites/coolnews"),
}));

vi.mock("next-auth/react", () => ({
  useSession: (): unknown => useSessionMock(),
  signOut: (...a: unknown[]): unknown => signOutMock(...a),
}));
vi.mock("next-themes", () => ({
  useTheme: (): unknown => ({ resolvedTheme: "dark", setTheme: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  usePathname: (): string => pathnameMock(),
}));

import { Sidebar } from "../Sidebar";

describe("Sidebar account footer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pathnameMock.mockReturnValue("/sites/coolnews");
  });
  afterEach(() => {
    cleanup();
  });

  it("shows who is signed in and a Sign out button", () => {
    useSessionMock.mockReturnValue({
      status: "authenticated",
      data: { user: { email: "staff@atomiclabs.io" } },
    });
    render(<Sidebar />);
    expect(screen.getByText("staff@atomiclabs.io")).toBeInTheDocument();
    expect(screen.getByText(/Signed in as/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(signOutMock).toHaveBeenCalledWith({ callbackUrl: "/auth/signin" });
  });

  it("shows a Sign in link back to the current page when signed out", () => {
    useSessionMock.mockReturnValue({ status: "unauthenticated", data: null });
    render(<Sidebar />);
    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link).toHaveAttribute("href", "/auth/signin?callbackUrl=%2Fsites%2Fcoolnews");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("shows neither while the session is loading", () => {
    useSessionMock.mockReturnValue({ status: "loading", data: null });
    render(<Sidebar />);
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("shows no Sign in link on the sign-in pages themselves", () => {
    pathnameMock.mockReturnValue("/auth/signin");
    useSessionMock.mockReturnValue({ status: "unauthenticated", data: null });
    render(<Sidebar />);
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });
});
