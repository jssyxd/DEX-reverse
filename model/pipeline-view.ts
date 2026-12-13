// Labels the model states and steps in the words of the reader who watches
// one wallet go from discovery to a verdict.

/** The variables the model exposes to the view. */
interface ModelVars {
  stage: "candidate" | "fetching" | "fetched" | "classified";
  failed: boolean;
  verdict: "bot" | "human" | "insufficient" | null;
}

export const title = "Screening one wallet: discovery, history, verdict";

export const colors = {
  discover: "blue",
  history: "orange",
  verdict: "purple",
};

export const state = (v: ModelVars): string => {
  switch (v.stage) {
    case "candidate":
      return "Candidate";
    case "fetching":
      return v.failed ? "Fetch failed" : "Fetching history";
    case "fetched":
      return "History fetched";
    case "classified":
      return v.verdict === "insufficient" ? "Insufficient history" : (v.verdict ?? "Classified");
  }
};

export const group = (v: ModelVars): string => {
  switch (v.stage) {
    case "candidate":
      return "discover";
    case "fetching":
    case "fetched":
      return "history";
    case "classified":
      return "verdict";
  }
};

export const step = (
  action: string,
  from: ModelVars,
  to: ModelVars,
): string | null => {
  switch (action) {
    case "StartFetch":
      return "discovery finds the wallet";
    case "FailFetch":
      return "the fetch fails [rate limit or crash]";
    case "ResumeFetch":
      return "resumes from the saved cursor";
    case "FinishFetch":
      return "the source runs out of pages";
    case "Classify":
      if (to.verdict === "insufficient") return "classified [too few trades]";
      return `classified as ${to.verdict}`;
    case "FetchPage":
    case "Done":
      return null;
    default:
      return action;
  }
};
