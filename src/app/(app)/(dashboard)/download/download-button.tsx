"use client";

import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { generateTemporaryLink } from "@/server/actions/temporary-links";

export const DownloadButton = () => {
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);

  const handleDownload = async () => {
    // The link's owner comes from the session on the server.
    const temporaryLinkId = await generateTemporaryLink();
    // Each link works once, so hand it to the person instead of spending it
    // on window.open and leaving them a dead fallback anchor.
    setDownloadUrl(`/download/${temporaryLinkId}`);
  };

  return (
    <div className="space-y-4">
      <Button onClick={() => void handleDownload()}>Generate Download Link</Button>

      {downloadUrl && (
        <p className="text-sm text-muted-foreground">
          Your link is ready. It works once, and for 30 minutes.
          <a
            href={downloadUrl}
            className={cn(buttonVariants({ variant: "link" }), "ml-1")}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open the download link
          </a>
        </p>
      )}
    </div>
  );
};
