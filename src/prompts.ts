/**
 * Reusable prompt templates exposed over MCP `prompts/list` / `prompts/get`.
 *
 * These are TEMPLATES: they return instructions for the calling client's model
 * to execute, which is the standard MCP contract. The previous versions on
 * /api/v1/mcp called a server-side `complete()` instead — that burned Misar.AI
 * credits on every prompt fetch, produced text the client had no way to steer,
 * and could not work at all on the stdio transport, where no inference
 * credential exists. Every tool name referenced below is a real tool in
 * `src/tools/`.
 */

import { apiFetch } from "./lib/api-client.js";
import { currentContext } from "./lib/context.js";
import { tryGetApiKey } from "./lib/auth.js";

export interface PromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface PromptDefinition {
  name: string;
  description: string;
  arguments: PromptArgument[];
  /**
   * Build the prompt text.
   *
   * MAY BE ASYNC: a single-shot prompt fetches the context it needs from the
   * blog API first (recent titles, a duplicate check) so the calling model
   * does not have to spend a round trip on tool calls to obtain it. Those are
   * REST reads against the caller's own blog — not model calls — so the
   * context costs no quota. See `draft_article_one_shot`.
   */
  build: (args: Record<string, string>) => string | Promise<string>;
}

/** The sliver of an article the context gather needs. */
interface ArticleSummary {
  title?: string;
  slug?: string;
  excerpt?: string;
  tags?: string[];
}

/**
 * Gather the context a single-shot article draft needs — in the caller's own
 * credentials, over REST, with NO model call.
 *
 * This is the trade the single-shot prompt makes. The ordinary
 * `draft_article` prompt tells the calling model to call `list_my_articles`,
 * `research_topic` and `search_articles` first, and each of those is a round
 * trip through the client's model — three provider requests before a word of
 * the article is written, each spending a slice of an RPM/RPS/RPD budget that
 * cannot be replenished.
 *
 * Fetching the same two lists server-side costs two REST reads against the
 * blog itself. The context reaches the model inside the ONE request that
 * writes the article, so the article costs one request instead of four.
 *
 * A failure here is NOT fatal: the draft still gets written, and the prompt
 * says plainly that the context was unavailable so the model does not invent
 * a list of the caller's articles.
 */
async function gatherArticleContext(topic: string): Promise<string> {
  const parts: string[] = [];

  // No credential, no fetch. `getApiKey()` throws when there is none, and a
  // prompt must not turn a missing key into a network attempt — nor into a
  // prompt that pretends it read the caller's articles.
  const hasCredential =
    currentContext() !== null ||
    Boolean(process.env.MISARBLOG_API_KEY?.trim()) ||
    tryGetApiKey() !== null;
  if (!hasCredential) {
    return (
      "[Your recent published titles could not be read — there is no blog credential in this session. " +
      "Write in a neutral house voice, and do not claim to know the caller's titles or to have checked for duplicates.]"
    );
  }

  try {
    const recent = await apiFetch<{ articles?: ArticleSummary[] }>(
      "/articles?status=published&limit=5",
    );
    const titles = (recent.articles ?? [])
      .map((a) => `- ${a.title ?? "(untitled)"}`)
      .join("\n");
    parts.push(
      "[Your recent published titles — match this voice, do not repeat these topics]\n" +
        (titles || "(none found)"),
    );
  } catch {
    parts.push(
      "[Your recent published titles could not be read — write in a neutral house voice, and do not claim to know their titles.]",
    );
  }

  if (topic) {
    try {
      const near = await apiFetch<{ articles?: ArticleSummary[] }>(
        `/articles?q=${encodeURIComponent(topic.slice(0, 120))}&limit=5`,
      );
      const list = (near.articles ?? [])
        .map((a) => `- ${a.title ?? "(untitled)"}`)
        .join("\n");
      parts.push(
        "[Published articles matching this topic — do not duplicate them]\n" +
          (list || "(none found)"),
      );
    } catch {
      parts.push(
        "[The duplicate check could not be run — write the topic as if it were new, and do not claim to have checked.]",
      );
    }
  }

  return parts.join("\n\n");
}

export const PROMPTS: PromptDefinition[] = [
  {
    name: "draft_article",
    description: "Write a complete, SEO-optimised article draft and save it to Misar.Blog.",
    arguments: [
      { name: "topic", description: "Topic, title idea, or detailed outline", required: true },
      {
        name: "tone",
        description: "professional | conversational | technical | beginner-friendly",
        required: false,
      },
      { name: "word_count", description: "Target word count (default 800)", required: false },
    ],
    build: (a) =>
      `Write a ${a.word_count || "800"}-word ${a.tone || "conversational"} article about: "${a.topic}".\n\n` +
      "Before writing:\n" +
      "1. Call list_my_articles (status=published, limit=5) and match the voice of those titles.\n" +
      "2. Call research_topic on the subject to gather angles and sources.\n" +
      "3. Call search_articles to check I have not already covered this — say so if I have.\n\n" +
      "Format as Markdown with ## headings and short paragraphs, opening with a meta description.\n\n" +
      "Then show me the draft and WAIT for approval. Only after I approve, call create_draft — " +
      "never publish_article without me explicitly asking to publish.",
  },
  {
    name: "draft_article_one_shot",
    description:
      "Write a complete article package in ONE reply — title, meta description, slug, excerpt, tags and body — with the context already gathered for you.",
    arguments: [
      { name: "topic", description: "Topic, title idea, or detailed outline", required: true },
      {
        name: "tone",
        description: "professional | conversational | technical | beginner-friendly",
        required: false,
      },
      { name: "word_count", description: "Target word count (default 800)", required: false },
    ],
    build: async (a) => {
      // The context this prompt needs is fetched HERE, from the blog API, in
      // the caller's own credentials — two REST reads, no model call. That is
      // the whole point of this prompt: the calling model does NOT spend
      // round trips on list_my_articles / search_articles / research_topic to
      // obtain what it needs. Those are provider requests, and the free-tier
      // quotas they spend (RPM/RPS/RPD) are the scarce resource.
      const topic = (a.topic || "").trim();
      const context = await gatherArticleContext(topic);
      return (
        `Write one complete article about: "${topic}".\n\n` +
        `${context}\n\n` +
        "Answer ONCE, with the complete article package in this exact shape:\n\n" +
        "TITLE: <the title>\n" +
        "META_DESCRIPTION: <one sentence, <= 160 characters>\n" +
        "SLUG: <url-slug>\n" +
        "EXCERPT: <one or two sentences>\n" +
        "TAGS: <comma-separated, 3-5>\n" +
        "BODY:\n<the complete article in Markdown, ## headings, short paragraphs>\n\n" +
        "Rules:\n" +
        "1. Do NOT call list_my_articles, search_articles or research_topic — the context " +
        "you need is in this message already, and each call is another request.\n" +
        "2. Do NOT split the article across several replies. One reply, the whole article.\n" +
        "3. If the context shows this topic is already covered, say so in ONE line at the top " +
        "and propose the angle that is genuinely different — then write it anyway.\n" +
        `4. Length: about ${a.word_count || "800"} words, tone ${a.tone || "conversational"}.\n` +
        "5. Show me the package and WAIT for my approval. Only after I approve, call " +
        "create_draft with the title, slug, excerpt, tags and body above — never " +
        "publish_article without me explicitly asking to publish."
      );
    },
  },
  {
    name: "improve_seo",
    description: "Audit an article for SEO/AEO/GEO and apply the improvements.",
    arguments: [
      { name: "article_slug", description: "Slug of the article to analyse", required: true },
    ],
    build: (a) =>
      `Audit the SEO of the article "${a.article_slug}".\n\n` +
      "1. Call get_article to fetch its title, excerpt, tags, and body.\n\n" +
      "Then report:\n" +
      "- An SEO score out of 100 with the reasoning behind it\n" +
      "- Keywords the piece should rank for but does not mention\n" +
      "- A rewritten title (under 60 characters)\n" +
      "- A rewritten meta description (under 155 characters)\n" +
      "- Three internal-link opportunities — use search_articles to find real published " +
      "articles to link to, and do not invent URLs\n" +
      "- What would make it quotable by AI answer engines (direct answers near the top, " +
      "clear headings, self-contained paragraphs)\n\n" +
      "Ask before calling update_article to apply any of it.",
  },
  {
    name: "write_newsletter",
    description: "Draft a newsletter issue from recent published articles.",
    arguments: [
      { name: "issue_title", description: "Newsletter subject line", required: true },
      { name: "num_articles", description: "How many articles to feature (default 3)", required: false },
    ],
    build: (a) =>
      `Draft a newsletter issue titled "${a.issue_title}".\n\n` +
      `1. Call list_my_articles (status=published, limit=${a.num_articles || "3"}) for the articles to feature.\n` +
      "2. Call list_newsletter_issues to see how my past issues are structured, and match that format.\n\n" +
      "For each article write a two-sentence hook that earns the click, using its real URL. " +
      "Open with a short personal intro and close with one call to action. " +
      "If there are fewer published articles than requested, say so rather than inventing any.",
  },
  {
    name: "article_ideas",
    description: "Generate article ideas grounded in what has and has not been covered.",
    arguments: [
      { name: "theme", description: "Theme or niche to generate ideas within", required: false },
      { name: "count", description: "How many ideas (default 10)", required: false },
    ],
    build: (a) =>
      `Generate ${a.count || "10"} article ideas${a.theme ? ` about ${a.theme}` : ""}.\n\n` +
      "1. Call list_my_articles to see what I have already covered — do not repeat it.\n" +
      "2. Call get_analytics_summary to see which existing topics actually drew traffic.\n" +
      `3. Call search_articles${a.theme ? ` for "${a.theme}"` : ""} to see what already exists on the platform.\n\n` +
      "For each idea give: a working title, the search intent it serves, why it fits my audience " +
      "based on the analytics, and a one-line angle that differentiates it from what already ranks. " +
      "Rank them by expected traffic and mark which are quick wins.",
  },
  {
    name: "social_caption",
    description: "Write platform-specific promotional captions for an article.",
    arguments: [
      { name: "article_slug", description: "Slug of the article to promote", required: true },
      { name: "platform", description: "twitter | linkedin | reddit | all (default all)", required: false },
    ],
    build: (a) =>
      `Write promotional captions for the article "${a.article_slug}".\n\n` +
      "1. Call get_article to read the actual content — do not write from the title alone.\n\n" +
      `Produce captions for ${a.platform && a.platform !== "all" ? a.platform : "X/Twitter, LinkedIn, and Reddit"}, ` +
      "each respecting its own norms: X under 280 characters with a hook first; LinkedIn longer, " +
      "first-person, with line breaks; Reddit conversational and non-promotional or it gets removed. " +
      "Include the real article URL. No hashtag stuffing.",
  },
  {
    name: "optimize_headline",
    description: "Generate and rank stronger headline options for an article.",
    arguments: [
      { name: "article_slug", description: "Slug of the article", required: false },
      { name: "topic", description: "Topic, if the article does not exist yet", required: false },
    ],
    build: (a) =>
      (a.article_slug
        ? `Improve the headline of the article "${a.article_slug}". Call get_article first to read it.`
        : `Generate headlines for an article about: ${a.topic || "(topic not supplied — ask me)"}.`) +
      "\n\n" +
      "Call suggest_titles and generate_title_seo for candidates, then present the best 5 in a table " +
      "scoring each on clarity, curiosity, keyword strength, and character count (flag anything over 60). " +
      "Recommend one and explain why in a single sentence.",
  },
  {
    name: "series_plan",
    description: "Plan a multi-part article series and set it up on Misar.Blog.",
    arguments: [
      { name: "topic", description: "Subject of the series", required: true },
      { name: "parts", description: "How many parts (default 5)", required: false },
    ],
    build: (a) =>
      `Plan a ${a.parts || "5"}-part article series on: ${a.topic}.\n\n` +
      "1. Call get_series to check I do not already have a series covering this.\n" +
      "2. Call list_my_articles — existing posts may become parts of it rather than being rewritten.\n\n" +
      "Design the arc so each part stands alone but builds on the last. For each part give a title, " +
      "a one-paragraph summary, and what the reader can do afterwards.\n\n" +
      "After I approve the plan, call create_series, then add_to_series for any existing article " +
      "that fits. Do not draft the new parts until I ask.",
  },
  {
    name: "engagement_report",
    description: "Summarise blog performance and recommend what to do next.",
    arguments: [
      { name: "days", description: "Look-back window in days (default 30)", required: false },
    ],
    build: (a) =>
      `Report on my blog performance over the last ${a.days || "30"} days.\n\n` +
      "Gather: get_analytics_summary, list_my_articles (status=published), " +
      "list_newsletter_subscribers, and get_reputation (upvotes received, tier and badges).\n\n" +
      "Report views, revenue, subscriber growth, and the best and worst performing article each " +
      "with a one-line reason. Close with the single highest-impact action for next month. " +
      "Keep it under 400 words, and state plainly if any figure was unavailable rather than estimating.",
  },
];

const BY_NAME = new Map(PROMPTS.map((p) => [p.name, p]));

export function listPrompts() {
  return PROMPTS.map(({ name, description, arguments: args }) => ({
    name,
    description,
    arguments: args,
  }));
}

export async function getPrompt(name: string, args: Record<string, string> = {}) {
  const prompt = BY_NAME.get(name);
  if (!prompt) return null;
  // `build` may be async — a single-shot prompt fetches the context it needs
  // from the blog API first.
  const text = await prompt.build(args);
  return {
    description: prompt.description,
    messages: [
      { role: "user" as const, content: { type: "text" as const, text } },
    ],
  };
}
