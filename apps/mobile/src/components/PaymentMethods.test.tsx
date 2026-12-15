import React from "react";
import { act, render, screen } from "@testing-library/react-native";
import type { PaymentMethods } from "@figbloom/shared";
import { PaymentMethodsCard } from "./PaymentMethods";
import { ThemeProvider } from "../ui/ThemeContext";

async function show(methods: PaymentMethods) {
  render(
    <ThemeProvider>
      <PaymentMethodsCard methods={methods} />
    </ThemeProvider>,
  );
  await act(async () => {});
}

describe("PaymentMethodsCard", () => {
  it("shows the account number under the paybill it goes with", async () => {
    await show({ paybill: "522522", paybillAccount: "SCHOOL-FEES", till: null, bank: null, notes: null });
    expect(screen.getByText("PAYBILL")).toBeTruthy();
    expect(screen.getByText("522522")).toBeTruthy();
    expect(screen.getByText("ACCOUNT NUMBER")).toBeTruthy();
    expect(screen.getByText("SCHOOL-FEES")).toBeTruthy();
  });

  it("shows no account number row when the school has set none, or when an API from before it sends no such field", async () => {
    await show({ paybill: "522522", paybillAccount: null, till: "123456", bank: null, notes: null });
    expect(screen.getByText("PAYBILL")).toBeTruthy();
    expect(screen.getByText("TILL NUMBER")).toBeTruthy();
    expect(screen.queryByText("ACCOUNT NUMBER")).toBeNull();
  });

  it("never shows an account number with no paybill beside it", async () => {
    await show({ paybill: null, paybillAccount: "STRAY", till: "123456", bank: null, notes: null });
    expect(screen.queryByText("ACCOUNT NUMBER")).toBeNull();
    expect(screen.queryByText("STRAY")).toBeNull();
  });
});
