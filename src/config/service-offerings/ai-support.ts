import { proofJuno, proofShipkit, proofSwell } from "./proof";
import type { Offering } from "./types";

export const aiAgents: Offering = {
  number: 4,
  slug: "ai-agents-for-back-office",
  title: "We build AI agents that automate your back office",
  shortName: "Back-office AI agents",
  pillar: false,
  parent: "ai-tools-for-business",
  metaTitle: "AI Agents for Back-Office Automation | Build And Serve",
  metaDescription:
    "Custom AI agents that handle repeating back-office work: intake, data entry, follow-ups and reports. Built with review steps and logs by senior engineers. Free scoping call.",
  intro:
    "For operators whose team spends the week copying data between inboxes, spreadsheets and software. We build an agent for one repeating job, with a person checking the parts that matter.",
  painHeading: "Where the back-office hours go",
  pains: [
    {
      title: "Skilled people do copy and paste",
      body: "Invoices, order forms and emails get retyped into another system by hand. It's slow, and every tired afternoon adds a few mistakes.",
    },
    {
      title: "Zapier chains break on anything unusual",
      body: "Fixed rules work until a document looks different. Then someone has to notice, find the failure and fix it by hand.",
    },
    {
      title: "You can't hand judgment calls to a script",
      body: "Reading a messy email or matching a line item takes judgment. Rules can't do it, and a chat window can't act on your systems.",
    },
    {
      title: "An unchecked agent is a liability",
      body: "If it can send or change things with no log and no review, one bad run reaches a customer or your books before anyone sees it.",
    },
  ],
  outcomes: [
    "One agent doing one named job, connected to the inbox, spreadsheet, CRM or accounting tool you already use",
    "Approval steps where a mistake would cost you, and full automation where it wouldn't",
    "A log of every action the agent took and what each run cost, readable by a non-engineer",
    "Source code and accounts in your name, with a short handover document",
  ],
  processHeading: "How an agent build runs",
  process: [
    {
      title: "Pick the job",
      body: "We walk through the week and choose one task with clear inputs, a clear result and enough volume to be worth it.",
    },
    {
      title: "Run it on your real files",
      body: "A prototype against a sample of your actual emails, forms or invoices, so we see the failure cases early and cheaply.",
    },
    {
      title: "Connect it and add guardrails",
      body: "Wire it into your systems with approval steps, permission limits, logging and a spend cap.",
    },
    {
      title: "Trial, then hand over",
      body: "Your team runs it alongside the manual process while we fix what real use turns up. Then we document it and step back, or stay on a care plan.",
    },
  ],
  proof: [proofJuno, proofShipkit, proofSwell],
  faqs: [
    {
      question: "What back-office work can an agent handle?",
      answer:
        "Intake of emails and forms, data entry between systems, document sorting, follow-up reminders, and recurring reports. We choose the narrowest job that saves real time.",
    },
    {
      question: "What stops the agent from making a costly mistake?",
      answer:
        "Permissions limited to the task, approval steps on anything that sends or changes important data, and a log of every action. We agree these rules with you before launch.",
    },
    {
      question: "Do we need clean data first?",
      answer:
        "No. Business data is usually messy. The prototype step shows how messy and what it takes to make the agent useful anyway.",
    },
    {
      question: "Will our data train someone else's model?",
      answer:
        "We choose providers and settings that don't train on your data and write down which ones. If your contracts require a specific vendor or region, tell us up front.",
    },
    {
      question: "How much does it cost?",
      answer:
        "It depends on the job. We scope it on a free 30-minute call and send a written proposal before any work starts. Our general rates are on the pricing page.",
    },
  ],
  related: [
    "ai-tools-for-business",
    "ai-customer-support-that-resolves",
    "add-ai-features-to-your-product",
  ],
  publishedAt: "2026-12-11",
};

export const aiSupport: Offering = {
  number: 5,
  slug: "ai-customer-support-that-resolves",
  title: "We build AI customer support that actually resolves tickets",
  shortName: "AI customer support",
  pillar: false,
  parent: "ai-tools-for-business",
  metaTitle: "AI Customer Support That Resolves Tickets | Build And Serve",
  metaDescription:
    "AI support built on your own help docs and order data, with a clean handoff to your team. Resolves routine tickets, escalates the rest. Senior engineers, free scoping call.",
  intro:
    "For teams buried in the same twenty questions. We build a support assistant that answers from your real policies and account data, and hands the hard cases to a person with the context attached.",
  painHeading: "Why most support bots disappoint",
  pains: [
    {
      title: "Customers get a loop, not an answer",
      body: "A bot that deflects and can't act makes people angrier. They type 'agent' three times and arrive at your team already annoyed.",
    },
    {
      title: "It doesn't know your policies or accounts",
      body: "A generic bot can't see an order, a booking or a refund rule. It guesses, and a wrong guess about money becomes a ticket of its own.",
    },
    {
      title: "Your team repeats itself all day",
      body: "Password resets, shipping status and opening hours fill the queue while the cases that need a human wait.",
    },
    {
      title: "Handoffs lose the story",
      body: "When the bot gives up, the customer repeats everything. Your agent starts cold with no summary and no idea what was tried.",
    },
  ],
  outcomes: [
    "An assistant that answers from your own help docs, policies and, where you allow it, live order or account data",
    "Routine requests resolved end to end, such as status checks, simple changes and standard returns",
    "Escalation to your team with the conversation summarized, inside the help desk you already use",
    "A report on what was resolved, what escalated and where the answers were weak",
  ],
  processHeading: "How a support build runs",
  process: [
    {
      title: "Read your ticket history",
      body: "We sort a sample of real tickets into what's routine, what needs judgment and what must never be automated.",
    },
    {
      title: "Build on your sources",
      body: "The assistant answers from your docs and policies, with the systems it can act in limited to what you approve.",
    },
    {
      title: "Test against real tickets",
      body: "We replay past tickets through it and review the answers with your team before any customer sees it.",
    },
    {
      title: "Launch to a slice, then widen",
      body: "Start with one channel or one ticket type, watch the resolution and escalation numbers, then expand as it earns trust.",
    },
  ],
  proof: [proofJuno, proofShipkit, proofSwell],
  faqs: [
    {
      question: "Which help desk and channels does it work with?",
      answer:
        "We connect to the tools you already use, such as an inbox, a help desk or a chat widget on your site. Tell us your setup on the call and we'll confirm what's practical.",
    },
    {
      question: "What percentage of tickets will it resolve?",
      answer:
        "We won't quote one before reading your tickets, because it depends entirely on what your customers ask. After reviewing a sample we'll tell you honestly what share looks automatable.",
    },
    {
      question: "What if it gives a wrong answer?",
      answer:
        "It answers only from sources you approve, says when it doesn't know and escalates instead of guessing. We replay past tickets to catch weak answers before launch and keep a log afterward.",
    },
    {
      question: "Can customers still reach a person?",
      answer:
        "Always. A clear route to your team is part of the design, and the handoff includes a summary so customers don't start over.",
    },
    {
      question: "How much does it cost?",
      answer:
        "It depends on your volume and systems. We scope it on a free 30-minute call and send a written proposal before any work starts.",
    },
  ],
  related: [
    "ai-tools-for-business",
    "ai-agents-for-back-office",
    "add-ai-features-to-your-product",
  ],
  publishedAt: "2026-12-11",
};
