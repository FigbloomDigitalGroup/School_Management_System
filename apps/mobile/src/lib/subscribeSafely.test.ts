import { NotOnApiError } from "@figbloom/shared";
import { subscribeSafely } from "./subscribeSafely";

describe("subscribeSafely", () => {
  it("gives back the stop function of a feed that starts", () => {
    const stop = jest.fn();
    const got = subscribeSafely(() => stop);
    got();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("gives a function that does nothing when the feed is not on the new system, instead of throwing into the screen", () => {
    const stop = subscribeSafely(() => { throw new NotOnApiError("Calls"); });
    expect(() => stop()).not.toThrow();
  });

  it("still throws any other failure", () => {
    expect(() => subscribeSafely(() => { throw new Error("broken"); })).toThrow("broken");
  });
});
