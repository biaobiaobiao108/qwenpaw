import {
  WindowedMarkdownTable,
  WindowedMarkdownTableBody,
} from "./WindowedMarkdownTable";
import React, { useDeferredValue, useRef, useMemo } from "react";
import { Markdown } from "@agentscope-ai/chat";
import { useEffectiveFontSize } from "../../contexts/FontSizeContext";
import { RenderableCodeBlock } from "../../components/RenderableCodeBlock/RenderableCodeBlock";
import type { ComponentProps } from "@ant-design/x-markdown";

import {
  segmentMarkdown,
  type MarkdownSegments,
} from "./historyMarkdownChunks";
import { MeasuredMessageWindow } from "./MeasuredMessageWindow";

// x-markdown passes domNode/streamStatus to every component; the SDK's
// default Link spreads them onto the DOM anchor. Strip them here.
function ChatMarkdownLink({
  domNode,
  streamStatus,
  ...props
}: Partial<ComponentProps>) {
  void domNode;
  void streamStatus;
  return <a {...props} />;
}

const chatCodeComponents = {
  table: WindowedMarkdownTable,
  tbody: WindowedMarkdownTableBody,
  a: ChatMarkdownLink,
  code: (props: React.ComponentProps<typeof RenderableCodeBlock>) => (
    <RenderableCodeBlock {...props} virtualize />
  ),
};

function AssistantMarkdownDocument({
  content,
  cursor,
}: {
  content: string;
  cursor: boolean;
  isStreaming?: boolean;
  messageId: string;
}) {
  const deferredContent = useDeferredValue(content);
  const baseFontSize = useEffectiveFontSize();
  return (
    <Markdown
      baseFontSize={baseFontSize}
      components={chatCodeComponents}
      content={deferredContent}
      cursor={cursor}
    />
  );
}

const MemoizedMarkdownDocument = React.memo(AssistantMarkdownDocument);

/** Share one semantic rendering path between persisted and streaming text. */
export function AssistantMarkdown(props: {
  content: string;
  cursor: boolean;
  isStreaming?: boolean;
  messageId: string;
}) {
  const previous = useRef<MarkdownSegments | undefined>(undefined);
  const segments = useMemo(() => {
    const next = segmentMarkdown(props.content, 32 * 1024, previous.current);
    previous.current = next;
    return next;
  }, [props.content]);
  const ids = useMemo(() => {
    let offset = 0;
    return segments.chunks.map((chunk) => {
      const id = `${props.messageId}:markdown:${offset}`;
      offset += chunk.length;
      return id;
    });
  }, [segments, props.messageId]);
  const renderChunk = (index: number) => (
    <MemoizedMarkdownDocument
      content={segments.chunks[index]}
      messageId={ids[index]}
      cursor={index === ids.length - 1 && props.cursor}
      isStreaming={
        index === ids.length - 1 && (props.isStreaming ?? props.cursor)
      }
    />
  );
  if (segments.chunks.length === 1)
    return <MemoizedMarkdownDocument {...props} />;
  return (
    <MeasuredMessageWindow ids={ids} cacheKey={`${props.messageId}:markdown`}>
      {renderChunk}
    </MeasuredMessageWindow>
  );
}
