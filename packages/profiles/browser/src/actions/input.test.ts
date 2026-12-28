import { expect, test } from "bun:test";
import { samePlace } from "./input.ts";

test("a place named in short is the same place spelled out, and no other", () => {
  expect(samePlace("Bengaluru, Karnataka, India", "Bengaluru, India")).toBe(true);
  expect(samePlace("Karnataka, India", "Bengaluru, India")).toBe(false);
  expect(samePlace("Paris, Texas, United States", "Paris, France")).toBe(false);
  expect(samePlace("Bengaluru, Karnataka, India", "India")).toBe(false);
  expect(samePlace("No, I have experience", "No experience")).toBe(false);
});
