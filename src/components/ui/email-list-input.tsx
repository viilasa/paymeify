"use client";

import * as React from "react";
import { Plus, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MAX_CLIENT_EMAILS, joinClientEmails, parseClientEmails } from "@/lib/emails";

/**
 * One input per client email, with "Add another email". Submits them all as a
 * single comma-separated `name` field.
 */
export function EmailListInput({
  id = "client_email",
  name = "client_email",
  defaultValue,
  placeholder = "hello@acmecoffee.com",
}: {
  id?: string;
  name?: string;
  defaultValue?: string | null;
  placeholder?: string;
}) {
  const [emails, setEmails] = React.useState<string[]>(() => {
    const parsed = parseClientEmails(defaultValue);
    return parsed.length ? parsed : [""];
  });

  const update = (index: number, value: string) =>
    setEmails((current) => current.map((email, i) => (i === index ? value : email)));

  const remove = (index: number) =>
    setEmails((current) => {
      const next = current.filter((_, i) => i !== index);
      return next.length ? next : [""];
    });

  const add = () =>
    setEmails((current) =>
      current.length >= MAX_CLIENT_EMAILS ? current : [...current, ""],
    );

  return (
    <div className="space-y-2">
      <input
        type="hidden"
        name={name}
        value={joinClientEmails(emails.map((e) => e.trim()).filter(Boolean))}
      />
      {emails.map((email, index) => (
        <div key={index} className="flex items-center gap-1.5">
          <Input
            id={index === 0 ? id : `${id}_${index}`}
            type="email"
            aria-label={index === 0 ? undefined : `Client email ${index + 1}`}
            value={email}
            onChange={(event) => update(index, event.target.value)}
            placeholder={index === 0 ? placeholder : "another@acmecoffee.com"}
            maxLength={160}
            className="min-w-0 flex-1"
          />
          {emails.length > 1 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove ${email || "email"}`}
              onClick={() => remove(index)}
            >
              <X />
            </Button>
          ) : null}
        </div>
      ))}
      {emails.length < MAX_CLIENT_EMAILS ? (
        <Button type="button" variant="ghost" size="sm" onClick={add} className="-ml-2">
          <Plus />
          Add another email
        </Button>
      ) : null}
    </div>
  );
}
