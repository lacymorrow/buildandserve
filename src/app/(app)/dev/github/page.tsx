"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Icons } from "@/components/assets/icons";
import { GitHubOAuthButton } from "@/components/buttons/github-oauth-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useSession } from "@/lib/auth/use-session";
import { disconnectGitHub } from "@/server/actions/github";

// Ensure GitHubSession matches the expected session structure
interface GitHubSession {
  user?: {
    id?: string;
    email?: string;
    githubUsername?: string | null;
  };
}

export default function DevToolsGitHubPage() {
  const { data: session, update: updateSession, status } = useSession();
  const [isLoadingDisconnect, setIsLoadingDisconnect] = useState(false);

  const user = (session as GitHubSession | null)?.user;
  const githubUsername = user?.githubUsername;
  const isConnected = !!githubUsername;
  const isAuthenticated = status === "authenticated";

  const handleDisconnect = async () => {
    if (!user?.id || !isConnected) return;

    setIsLoadingDisconnect(true);
    try {
      await disconnectGitHub();
      // Force a session update to reflect the change immediately
      await updateSession({ force: true });
      toast.success("GitHub account disconnected successfully");
    } catch (error) {
      console.error("GitHub disconnect error:", error);
      toast.error(error instanceof Error ? error.message : "Failed to disconnect GitHub account.");
    } finally {
      setIsLoadingDisconnect(false);
    }
  };

  if (status === "loading") {
    return (
      <div className="flex h-full items-center justify-center">
        <Icons.spinner className="h-8 w-8 animate-spin" />
      </div>
    );
  }

  if (!isAuthenticated) {
    return <p>Please log in to manage GitHub connection.</p>;
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>DevTools: GitHub Connection Management</CardTitle>
          <CardDescription>
            Inspect and disconnect the GitHub account linked to your user. Connecting goes through
            OAuth, which is what proves you control the account; this page used to set the username
            from a text field, which let any account claim repository access (LAC-5036).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <p className="text-sm font-medium">
              Current Status:{" "}
              {isConnected ? (
                <span className="text-green-600">Connected as {githubUsername}</span>
              ) : (
                <span className="text-red-600">Not Connected</span>
              )}
            </p>
          </div>
          {isConnected ? (
            <Button
              variant="destructive"
              onClick={() => void handleDisconnect()}
              disabled={isLoadingDisconnect}
              className="w-full sm:w-auto"
            >
              {isLoadingDisconnect && <Icons.spinner className="mr-2 h-4 w-4 animate-spin" />}
              Disconnect
            </Button>
          ) : (
            <GitHubOAuthButton className="sm:max-w-xs" isConnected={false} />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
