import { StyleSheet, Text } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { CardList, CardRowView, type CardRow } from "../ui/CardList";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

const row = (n: number, extra: Partial<CardRow> = {}): CardRow => ({ key: `r${n}`, title: `Homework ${n}`, ...extra });

describe("CardList", () => {
  it("draws each row as a card with its title, subtitle and meta lines, in order", () => {
    render(<CardList rows={[row(1, { subtitle: "Class 4B", meta: ["Due Fri 13 Nov", "12 of 30 handed in"] }), row(2)]} />);
    for (const text of ["Homework 1", "Class 4B", "Due Fri 13 Nov", "12 of 30 handed in", "Homework 2"]) expect(screen.getByText(text)).toBeTruthy();
    const titles = screen.getAllByText(/^Homework/).map((n) => n.props.children);
    expect(titles).toEqual(["Homework 1", "Homework 2"]);
  });

  it("draws a trailing element at the end of the card", () => {
    render(<CardList rows={[row(1, { trailing: <Text>OVERDUE</Text> })]} />);
    expect(screen.getByText("OVERDUE")).toBeTruthy();
  });

  it("is not tappable unless the row has an onPress", () => {
    render(<CardList rows={[row(1)]} />);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByTestId("icon-ChevronRight")).toBeNull();
  });

  it("makes a row with an onPress a button, at least 44dp tall, with a chevron, that reads out its text", () => {
    const onPress = jest.fn();
    render(<CardList rows={[row(1, { subtitle: "Class 4B", meta: ["Due Fri 13 Nov"], onPress })]} />);
    const card = screen.getByRole("button", { name: "Homework 1. Class 4B. Due Fri 13 Nov" });
    expect(StyleSheet.flatten(card.props.style).minHeight).toBeGreaterThanOrEqual(44);
    expect(screen.getByTestId("icon-ChevronRight")).toBeTruthy();
    fireEvent.press(card);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("uses the label it is given instead of reading the text out", () => {
    render(<CardList rows={[row(1, { onPress: () => {}, accessibilityLabel: "Open homework 1", accessibilityHint: "Shows who has handed it in" })]} />);
    const card = screen.getByRole("button", { name: "Open homework 1" });
    expect(card.props.accessibilityHint).toBe("Shows who has handed it in");
  });

  describe("when there are no rows", () => {
    it("says so, with the words it is given and an action", () => {
      render(<CardList rows={[]} emptyTitle="No homework" emptyBody="Set some and it will show here." emptyAction={<Text>ADD</Text>} />);
      expect(screen.getByText("No homework")).toBeTruthy();
      expect(screen.getByText("Set some and it will show here.")).toBeTruthy();
      expect(screen.getByText("ADD")).toBeTruthy();
    });

    it("has a plain default message", () => {
      render(<CardList rows={[]} />);
      expect(screen.getByText("Nothing here yet")).toBeTruthy();
    });

    it("draws skeleton cards instead, named 'Loading' for a screen reader, while the first load is under way", () => {
      render(<CardList rows={[]} loading skeletonRows={3} emptyTitle="No homework" />);
      expect(screen.queryByText("No homework")).toBeNull();
      const loading = screen.getByLabelText("Loading");
      expect(loading.props.accessibilityState).toMatchObject({ busy: true });
      expect(loading.props.children).toHaveLength(3);
    });
  });

  it("keeps showing the rows while loading more or refreshing, instead of going back to skeletons", () => {
    render(<CardList rows={[row(1)]} loading />);
    expect(screen.getByText("Homework 1")).toBeTruthy();
    expect(screen.queryByLabelText("Loading")).toBeNull();
  });

  it("puts the footer under the cards, and only when there are cards", () => {
    render(<CardList rows={[row(1)]} footer={<Text>FOOTER</Text>} />);
    expect(screen.getByText("FOOTER")).toBeTruthy();
    screen.unmount();
    render(<CardList rows={[]} footer={<Text>FOOTER</Text>} />);
    expect(screen.queryByText("FOOTER")).toBeNull();
  });

  it("exports the single card, for a screen that draws its own FlatList", () => {
    render(<CardRowView row={row(7)} />);
    expect(screen.getByText("Homework 7")).toBeTruthy();
  });

  it.each(["light", "dark"] as const)("draws the title in ink on a card in %s", async (scheme) => {
    const view = await renderIn(scheme, <CardList rows={[row(1, { subtitle: "Class 4B" })]} />);
    const t = themes[scheme].t.appSurface;
    expect(StyleSheet.flatten(screen.getByText("Homework 1").props.style).color).toBe(t.ink);
    expect(StyleSheet.flatten(screen.getByText("Class 4B").props.style).color).toBe(t.inkMuted);
    await act(async () => { view.unmount(); });
  });
});
