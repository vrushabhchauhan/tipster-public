import { describe, expect, it } from "vitest";
import {
  ROUTE_LINK_HOSTS,
  RouteLinkError,
  buildIrctcLink,
  buildMapsLink,
  buildRedbusLink,
  checkRouteLink,
  irctcDate,
  parseBusCity,
  redbusDate,
} from "../../../src/regions/in/links/index.js";

/** Runs `run` and returns the code of the {@link RouteLinkError} that it throws. */
function errorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RouteLinkError);
    return (error as RouteLinkError).code;
  }
  throw new Error("Expected a RouteLinkError.");
}

describe("date formats", () => {
  it("formats a date for redBus as DD-Mon-YYYY", () => {
    expect(redbusDate("2026-12-12")).toBe("12-Dec-2026");
    expect(redbusDate("2027-01-05")).toBe("05-Jan-2027");
    expect(redbusDate("2028-02-29")).toBe("29-Feb-2028");
  });

  it("formats a date for IRCTC as DD/MM/YYYY", () => {
    expect(irctcDate("2026-12-12")).toBe("12/12/2026");
    expect(irctcDate("2027-03-01")).toBe("01/03/2027");
  });

  it("refuses a date that is not a real YYYY-MM-DD date", () => {
    for (const date of ["2026-02-30", "2027-02-29", "12-12-2026", "2026-13-01", "", "2026-12-12T00:00"]) {
      expect(errorCode(() => redbusDate(date))).toBe("INVALID_DATE");
      expect(errorCode(() => irctcDate(date))).toBe("INVALID_DATE");
    }
  });
});

describe("checkRouteLink (host allowlist)", () => {
  it("lists the route hosts of region in and Google Maps", () => {
    expect(Object.keys(ROUTE_LINK_HOSTS).sort()).toEqual(["www.google.com", "www.irctc.co.in", "www.redbus.in"]);
  });

  it("accepts an https link on an allowed host and path", () => {
    expect(checkRouteLink("https://www.irctc.co.in/nget/train-search")).toBe("https://www.irctc.co.in/nget/train-search");
    expect(checkRouteLink("https://www.redbus.in/bus-tickets/mumbai-to-goa")).toBe(
      "https://www.redbus.in/bus-tickets/mumbai-to-goa",
    );
    expect(checkRouteLink("https://www.redbus.in/")).toBe("https://www.redbus.in/");
    expect(checkRouteLink("https://www.google.com/maps/dir/?api=1")).toBe("https://www.google.com/maps/dir/?api=1");
  });

  it("refuses a host that is not on the allowlist", () => {
    for (const url of [
      "https://www.ixigo.com/trains",
      "https://redbus.in/bus-tickets/mumbai-to-goa",
      "https://www.redbus.in.evil.example/bus-tickets/x",
      "https://www.irctc.co.in:8443/nget/train-search",
    ]) {
      expect(errorCode(() => checkRouteLink(url))).toBe("HOST_NOT_ALLOWED");
    }
  });

  it("refuses an allowed host with a path that the host does not allow", () => {
    for (const url of [
      "https://www.google.com/search?q=x",
      "https://www.google.com/maps/place/Goa",
      "https://www.redbus.in/account",
      "https://www.redbus.in/bus-tickets/mumbai",
      "https://www.redbus.in/bus-tickets/mumbai-to-goa/x",
      "https://www.irctc.co.in/nget/profile",
    ]) {
      expect(errorCode(() => checkRouteLink(url))).toBe("HOST_NOT_ALLOWED");
    }
  });

  it("refuses a host name that is only an Object property", () => {
    expect(errorCode(() => checkRouteLink("https://constructor/maps/dir/"))).toBe("HOST_NOT_ALLOWED");
  });

  it("refuses a link that is not https or that holds credentials", () => {
    for (const url of [
      "http://www.irctc.co.in/nget/train-search",
      "https://user:pw@www.irctc.co.in/nget/train-search",
      "javascript:alert(1)",
      "https://www.redbus.in/bus-tickets/a b",
      `https://www.redbus.in/bus-tickets/${"a".repeat(2100)}`,
    ]) {
      expect(errorCode(() => checkRouteLink(url))).toBe("INVALID_LINK");
    }
  });
});

describe("buildIrctcLink", () => {
  it("opens the IRCTC search page and gives the values to enter", () => {
    const link = buildIrctcLink({ from: "MMCT", to: "MAO", date: "2026-12-12" });
    expect(link).toEqual({
      provider: "irctc",
      label: "IRCTC",
      mode: "train",
      url: "https://www.irctc.co.in/nget/train-search",
      link_kind: "search",
      enter_on_site: { from: "MMCT", to: "MAO", date: "12/12/2026" },
    });
  });

  it("refuses a station code that is not 1 to 5 upper-case letters", () => {
    for (const code of ["", "mao", "ABCDEF", "M1", "MA O"]) {
      expect(errorCode(() => buildIrctcLink({ from: code, to: "MAO", date: "2026-12-12" }))).toBe("INVALID_STATION");
      expect(errorCode(() => buildIrctcLink({ from: "MMCT", to: code, date: "2026-12-12" }))).toBe("INVALID_STATION");
    }
  });

  it("refuses the same station at both ends", () => {
    expect(errorCode(() => buildIrctcLink({ from: "MAO", to: "MAO", date: "2026-12-12" }))).toBe("SAME_PLACE");
  });

  it("refuses a date that is not valid", () => {
    expect(errorCode(() => buildIrctcLink({ from: "MMCT", to: "MAO", date: "2026-02-30" }))).toBe("INVALID_DATE");
  });
});

describe("parseBusCity", () => {
  it("reads a slug and a numeric id", () => {
    expect(parseBusCity("mumbai:462")).toEqual({ slug: "mumbai", id: 462 });
    expect(parseBusCity("navi-mumbai:12345")).toEqual({ slug: "navi-mumbai", id: 12345 });
  });

  it("returns null for no value", () => {
    expect(parseBusCity(null)).toBeNull();
  });

  it("refuses a value in another format", () => {
    for (const value of ["mumbai", "Mumbai:462", "mumbai:0", "mumbai:462:1", ":462", "mumbai:-1", "mum bai:462"]) {
      expect(errorCode(() => parseBusCity(value))).toBe("INVALID_BUS_CITY");
    }
  });
});

describe("buildRedbusLink", () => {
  const mumbai = { name: "Mumbai", ref: { slug: "mumbai", id: 462 } };
  const goa = { name: "Goa", ref: { slug: "goa", id: 210 } };

  it("builds the dated search link when both cities have a redBus slug and id", () => {
    const link = buildRedbusLink({ from: mumbai, to: goa, date: "2026-12-12" });
    expect(link).toEqual({
      provider: "redbus",
      label: "redBus",
      mode: "bus",
      url:
        "https://www.redbus.in/bus-tickets/mumbai-to-goa?fromCityId=462&fromCityName=Mumbai" +
        "&toCityId=210&toCityName=Goa&onward=12-Dec-2026&doj=12-Dec-2026",
      link_kind: "search",
      enter_on_site: null,
    });
  });

  it("encodes a city name with spaces and non-ASCII letters in the query", () => {
    const link = buildRedbusLink({
      from: { name: "Navi Mumbai", ref: { slug: "navi-mumbai", id: 1 } },
      to: { name: "Beṅgaḷūru", ref: { slug: "bangalore", id: 122 } },
      date: "2026-12-12",
    });
    const url = new URL(link.url);
    expect(url.pathname).toBe("/bus-tickets/navi-mumbai-to-bangalore");
    expect(link.url).toContain("fromCityName=Navi+Mumbai");
    expect(link.url).toContain("toCityName=Be%E1%B9%85ga%E1%B8%B7%C5%ABru");
    expect(url.searchParams.get("toCityName")).toBe("Beṅgaḷūru");
  });

  it("falls back to the redBus search form when a city has no redBus id", () => {
    const link = buildRedbusLink({ from: { name: "Navi Mumbai", ref: null }, to: goa, date: "2026-12-12" });
    expect(link.url).toBe("https://www.redbus.in/");
    expect(link.enter_on_site).toEqual({ from: "Navi Mumbai", to: "Goa", date: "12-Dec-2026" });
    const other = buildRedbusLink({ from: mumbai, to: { name: "Beṅgaḷūru", ref: null }, date: "2026-12-12" });
    expect(other.url).toBe("https://www.redbus.in/");
    expect(other.enter_on_site).toEqual({ from: "Mumbai", to: "Beṅgaḷūru", date: "12-Dec-2026" });
  });

  it("keeps a decomposed non-ASCII name in one Unicode form (NFC)", () => {
    const link = buildRedbusLink({
      from: { name: "Beṅgaḷūru".normalize("NFD"), ref: { slug: "bangalore", id: 122 } },
      to: goa,
      date: "2026-12-12",
    });
    expect(new URL(link.url).searchParams.get("fromCityName")).toBe("Beṅgaḷūru".normalize("NFC"));
  });

  it("refuses an empty or unsafe city name", () => {
    for (const name of ["", "   ", "Go‮a", "Go\na", "x".repeat(121)]) {
      expect(errorCode(() => buildRedbusLink({ from: { name, ref: null }, to: goa, date: "2026-12-12" }))).toBe(
        "INVALID_CITY_NAME",
      );
    }
  });

  it("refuses the same city at both ends", () => {
    expect(errorCode(() => buildRedbusLink({ from: goa, to: { name: " goa ", ref: null }, date: "2026-12-12" }))).toBe(
      "SAME_PLACE",
    );
  });

  it("refuses a date that is not valid", () => {
    expect(errorCode(() => buildRedbusLink({ from: mumbai, to: goa, date: "2026-12-32" }))).toBe("INVALID_DATE");
  });
});

describe("buildMapsLink", () => {
  it("builds a Google Maps transit directions link", () => {
    const link = buildMapsLink({ from: "Mumbai", to: "Goa", mode: "train" });
    expect(link).toEqual({
      provider: "google-maps",
      label: "Google Maps",
      mode: "train",
      url: "https://www.google.com/maps/dir/?api=1&origin=Mumbai&destination=Goa&travelmode=transit",
      link_kind: "search",
      enter_on_site: null,
    });
  });

  it("encodes spaces, commas and non-ASCII letters", () => {
    const link = buildMapsLink({ from: "Navi Mumbai, India", to: "Beṅgaḷūru", mode: "bus" });
    expect(link.url).toBe(
      "https://www.google.com/maps/dir/?api=1&origin=Navi+Mumbai%2C+India" +
        "&destination=Be%E1%B9%85ga%E1%B8%B7%C5%ABru&travelmode=transit",
    );
    expect(link.mode).toBe("bus");
  });

  it("refuses an empty name and the same place at both ends", () => {
    expect(errorCode(() => buildMapsLink({ from: " ", to: "Goa", mode: "bus" }))).toBe("INVALID_CITY_NAME");
    expect(errorCode(() => buildMapsLink({ from: "GOA", to: "goa", mode: "bus" }))).toBe("SAME_PLACE");
  });
});
