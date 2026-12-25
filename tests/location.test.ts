import { describe, expect, it } from "bun:test";
import { placeOf } from "../src/location";

describe("where a listing is", () => {
  it("recognises US locations as boards write them", () => {
    for (const loc of [
      "Tysons, Virginia",
      "New York, NY",
      "Washington, D.C.",
      "Hub - San Francisco",
      "Remote - US",
      "Gallup, New Mexico, United States",
      "Carmel, Indiana — Hybrid",
      "Houston",
    ])
      expect(placeOf(loc)).toBe("us");
  });
  it("recognises locations abroad", () => {
    for (const loc of [
      "London, United Kingdom",
      "Kraków, Lesser Poland Voivodeship, Poland",
      "Hub - Porto",
      "Remote - Ukraine",
      "Toronto, Ontario, Canada",
      "Bengaluru, India",
      "Bangalore, IN",
      "Berlin, DE",
      "EMEA",
    ])
      expect(placeOf(loc)).toBe("abroad");
  });
  it("puts a US town named after a city abroad in its state", () => {
    for (const loc of ["Paris, TX", "London, OH", "London, OH 43140", "Paris, TN, United States", "Paris, Texas", "Paris, KY · Hybrid"])
      expect(placeOf(loc)).toBe("us");
    for (const loc of ["Paris, France", "London, UK", "London, ON, Canada", "Paris", "Berlin, DE", "Bangalore, IN", "Toronto, CA", "Tel Aviv, IL"])
      expect(placeOf(loc)).toBe("abroad");
    expect(placeOf("Remote")).toBe("unknown");
  });
  it("takes a state code for the country only after that country's own cities", () => {
    for (const loc of ["Dublin, CA", "Dublin, CA 94568", "Ontario, CA", "Ontario, CA 91761", "Warsaw, IN", "Geneva, IL"]) expect(placeOf(loc)).toBe("us");
    for (const loc of [
      "Kitchener, Ontario, CA",
      "Toronto, Ontario, CA",
      "Toronto, ON, CA",
      "London, CA",
      "Vancouver, British Columbia, CA",
      "Bengaluru, Karnataka, IN",
      "Munich, DE",
      "Ontario, Canada",
      "Ontario",
      "Dublin, IE",
      "Dublin",
    ])
      expect(placeOf(loc)).toBe("abroad");
  });
  it("does not guess", () => {
    for (const loc of [null, "", "Remote", "Hybrid", "Springfield"]) expect(placeOf(loc)).toBe("unknown");
  });
});
