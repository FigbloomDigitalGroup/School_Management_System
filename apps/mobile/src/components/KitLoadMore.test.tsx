import { StyleSheet } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { LoadMore } from "../ui/LoadMore";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

type Props = Partial<React.ComponentProps<typeof LoadMore>>;
const footer = (props: Props = {}) => <LoadMore hasMore loading={false} onLoadMore={() => {}} {...props} />;

describe("LoadMore", () => {
  it("offers a 'Load more' button while there is more, and asks for the next page when pressed", () => {
    const onLoadMore = jest.fn();
    render(footer({ onLoadMore }));
    fireEvent.press(screen.getByRole("button", { name: "Load more" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("shows nothing once the list is complete", () => {
    const { toJSON } = render(footer({ hasMore: false }));
    expect(toJSON()).toBeNull();
  });

  it("shows progress, politely announced, and no button, while the next page is on its way", () => {
    render(footer({ loading: true }));
    const progress = screen.getByLabelText("Loading more");
    expect(progress.props.accessibilityState).toMatchObject({ busy: true });
    expect(progress.props.accessibilityLiveRegion).toBe("polite");
    expect(screen.getByText("Loading more")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("still shows the spinner when hasMore is already false, because the last page is on its way", () => {
    render(footer({ loading: true, hasMore: false }));
    expect(screen.getByLabelText("Loading more")).toBeTruthy();
  });

  it("says why a page failed, with an icon, and offers 'Try again' in place of 'Load more'", () => {
    const onLoadMore = jest.fn();
    const onRetry = jest.fn();
    render(footer({ error: "Couldn't load more.", onLoadMore, onRetry }));
    expect(screen.getByText("Couldn't load more.")).toBeTruthy();
    expect(screen.getByTestId("icon-CircleAlert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it("shows a failure even when the last attempt left hasMore false, so it never reads as the end of the list", () => {
    render(footer({ hasMore: false, error: "Couldn't load more." }));
    expect(screen.getByText("Couldn't load more.")).toBeTruthy();
  });

  it("retries with onLoadMore when no separate onRetry is given", () => {
    const onLoadMore = jest.fn();
    render(footer({ error: "Couldn't load more.", onLoadMore }));
    fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("treats an empty error as no error, and loading as more important than an error", () => {
    render(footer({ error: "" }));
    expect(screen.getByRole("button", { name: "Load more" })).toBeTruthy();
    screen.unmount();
    render(footer({ error: "Couldn't load more.", loading: true }));
    expect(screen.queryByText("Couldn't load more.")).toBeNull();
    expect(screen.getByLabelText("Loading more")).toBeTruthy();
  });

  it.each(["light", "dark"] as const)("draws the failure in the bad text colour of %s", async (scheme) => {
    const view = await renderIn(scheme, footer({ error: "Couldn't load more." }));
    expect(StyleSheet.flatten(screen.getByText("Couldn't load more.").props.style).color).toBe(themes[scheme].t.status.badText);
    await act(async () => { view.unmount(); });
  });
});
