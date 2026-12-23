import { proofCreditKarma, proofShipkit, proofSwell } from "./proof";
import type { Offering } from "./types";

export const redesign: Offering = {
  number: 23,
  slug: "redesign-outdated-websites",
  title: "We redesign outdated websites",
  shortName: "Website redesign",
  pillar: false,
  parent: "websites-and-digital-presence",
  metaTitle: "Website Redesign for Outdated Sites | Build And Serve",
  metaDescription:
    "Your site looks old, loads slowly or breaks on phones. We redesign it, keep the URLs and rankings you've earned, and launch without downtime. Next.js, based in Charlotte.",
  intro:
    "For businesses with a site that worked once and now holds them back. We rebuild it so it looks current, loads fast and keeps the search traffic you already have.",
  painHeading: "Signs the site is costing you",
  pains: [
    {
      title: "It looks like 2014",
      body: "Visitors judge a business by its site. Tiny text, stretched photos and a layout built for desktop make a good company look careless.",
    },
    {
      title: "It breaks or crawls on a phone",
      body: "Most of your visitors are on mobile. Pop-ups that can't be closed and pages that take ten seconds to load send them to a competitor.",
    },
    {
      title: "Nobody dares touch it",
      body: "The developer is gone, the plugins are out of date and every change risks breaking something. So the hours and phone number stay wrong.",
    },
    {
      title: "A redesign could wipe out your rankings",
      body: "Changing URLs without redirects throws away years of search traffic. Many owners put off a redesign because they've seen this happen.",
    },
  ],
  outcomes: [
    "A modern, mobile-first site in your brand, on your domain",
    "Old URLs redirected one to one, so the search traffic you earned carries over",
    "Pages that load fast and pass the basic speed and accessibility checks",
    "A simple way to update text, hours and images without calling a developer",
  ],
  processHeading: "How a redesign runs",
  process: [
    {
      title: "Audit what you have",
      body: "We list every page, see which ones get traffic and leads, and decide what stays, what gets merged and what goes.",
    },
    {
      title: "Redesign and rebuild",
      body: "A new design in your brand, built for phones first. You review it on a live preview, not a static mockup.",
    },
    {
      title: "Move it without losing anything",
      body: "Redirects from every old URL, metadata and analytics carried over, and a check across devices before the switch.",
    },
    {
      title: "Launch and look after it",
      body: "We watch search and error reports after launch and fix what turns up. Hosting and updates are available on a monthly plan.",
    },
  ],
  proof: [proofShipkit, proofCreditKarma, proofSwell],
  faqs: [
    {
      question: "Will we lose our Google rankings?",
      answer:
        "Not if the move is planned. We map old URLs to new ones, keep content that already ranks and set up redirects before launch. No one can promise rankings never move, but we remove the avoidable risks.",
    },
    {
      question: "Can you redesign without changing our content?",
      answer:
        "Yes. We can keep your copy and rework the look and structure, or tighten the wording where it's holding you back. You decide how far to go.",
    },
    {
      question: "Our site is on WordPress, Wix or Squarespace. Is that a problem?",
      answer:
        "No. We move content across and keep your URLs. We'll tell you honestly whether a rebuild or a cleanup of the current platform makes more sense.",
    },
    {
      question: "Will the site be down during the switch?",
      answer:
        "No. We build the new site alongside the old one and switch the domain when it's ready and checked.",
    },
    {
      question: "How much does a redesign cost?",
      answer:
        "Our pricing page lists starting points and the minimum engagement. We confirm the exact price in writing after a free call.",
    },
  ],
  related: [
    "websites-and-digital-presence",
    "marketing-sites-that-convert",
    "take-over-your-codebase",
  ],
  publishedAt: "2026-12-11",
};
