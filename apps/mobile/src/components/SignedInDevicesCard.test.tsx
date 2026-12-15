import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { apiListMySessions, apiRevokeMySession, onApi } from "@figbloom/shared";
import { SignedInDevicesCard } from "./SignedInDevicesCard";

jest.mock("@figbloom/shared", () => {
  const actual = jest.requireActual("@figbloom/shared");
  return {
    ...actual,
    onApi: jest.fn(() => true),
    apiListMySessions: jest.fn(),
    apiRevokeMySession: jest.fn(),
  };
});

const mockedOnApi = onApi as jest.MockedFunction<typeof onApi>;
const mockedList = apiListMySessions as jest.MockedFunction<typeof apiListMySessions>;
const mockedRevoke = apiRevokeMySession as jest.MockedFunction<typeof apiRevokeMySession>;

describe("SignedInDevicesCard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedOnApi.mockReturnValue(true);
  });

  it("renders nothing off the API build", () => {
    mockedOnApi.mockReturnValue(false);
    const view = render(<SignedInDevicesCard tint="#17402A" />);
    expect(view.toJSON()).toBeNull();
    expect(mockedList).not.toHaveBeenCalled();
  });

  it("lists sessions, marks this phone, and signs out other sessions", async () => {
    mockedList.mockResolvedValue([
      {
        id: "s-1",
        kind: "device",
        deviceLabel: "Android phone",
        createdAt: "2026-12-14T08:00:00.000Z",
        lastSeenAt: "2026-12-14T09:00:00.000Z",
        expiresAt: "2027-01-13T08:00:00.000Z",
        current: true,
      },
      {
        id: "s-2",
        kind: "web",
        deviceLabel: null,
        createdAt: "2026-12-14T07:00:00.000Z",
        lastSeenAt: "2026-12-14T07:30:00.000Z",
        expiresAt: "2026-12-14T15:00:00.000Z",
        current: false,
      },
    ]);
    mockedRevoke.mockResolvedValue(undefined);

    render(<SignedInDevicesCard tint="#17402A" />);

    expect(await screen.findByText("Android phone")).toBeTruthy();
    expect(screen.getByText("This phone")).toBeTruthy();
    expect(screen.getByText("Web browser")).toBeTruthy();

    fireEvent.press(screen.getByText("Sign out"));

    await waitFor(() => {
      expect(mockedRevoke).toHaveBeenCalledWith("s-2");
    });
    await waitFor(() => {
      expect(screen.queryByText("Web browser")).toBeNull();
    });
  });
});
