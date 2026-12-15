import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { ActingForBanner } from "./ActingForBanner";
import { ThemeProvider } from "../ui/ThemeContext";

describe("ActingForBanner", () => {
  it("shows organization and school names and fires onExit when tapped", async () => {
    const onExit = jest.fn();
    render(
      <ThemeProvider>
        <ActingForBanner orgName="Kijani Trust" schoolName="Kijani Ridge High" onExit={onExit} />
      </ThemeProvider>,
    );
    await act(async () => {});

    expect(await screen.findByText(/Kijani Trust/)).toBeTruthy();
    expect(screen.getByText(/Kijani Ridge High/)).toBeTruthy();
    expect(screen.getByText(/you are not this school's own admin/i)).toBeTruthy();

    fireEvent.press(screen.getByText("Exit to organization"));
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
