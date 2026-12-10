import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const providerProps = vi.fn();

vi.mock("next-auth/react", () => ({
  SessionProvider: (props: {
    children: React.ReactNode;
    refetchOnWindowFocus?: boolean;
    refetchInterval?: number;
  }): React.ReactElement => {
    providerProps({
      refetchOnWindowFocus: props.refetchOnWindowFocus,
      refetchInterval: props.refetchInterval,
    });
    return <>{props.children}</>;
  },
}));

import { AuthSessionProvider } from "../AuthSessionProvider";

describe("AuthSessionProvider", () => {
  afterEach(() => {
    cleanup();
    providerProps.mockReset();
  });

  it("doesn't refetch the session on window focus or on a timer", () => {
    render(
      <AuthSessionProvider>
        <p>child</p>
      </AuthSessionProvider>,
    );
    expect(screen.getByText("child")).toBeInTheDocument();
    expect(providerProps).toHaveBeenCalledWith({ refetchOnWindowFocus: false, refetchInterval: 0 });
  });
});
