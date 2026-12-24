"use client";

import { ExternalLinkIcon, GitMergeIcon } from "lucide-react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

/** In place of a merge button on a pull request only a person can merge: why, and the way to it. */
export function MergeOnGithub({ reason, prUrl }: { reason: string; prUrl: string }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button size="sm" />}>
        <GitMergeIcon data-icon="inline-start" />
        Merge on GitHub
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Merge this one on GitHub</AlertDialogTitle>
          <AlertDialogDescription>{reason}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button render={<a href={prUrl} target="_blank" rel="noreferrer" />}>
            Open the pull request
            <ExternalLinkIcon data-icon="inline-end" />
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
