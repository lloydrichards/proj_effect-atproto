import { XrpcClient } from "effect-atproto";
import { getTimeline, type TimelinePost } from "@repo/domain/Timeline";
import { Array as Arr, Effect, Layer, Option, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { FetchHttpClient } from "effect/http";
import { Component, Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { appViewOrigin, browserRequest, BrowserXrpc } from "./services";
import { previewFetch } from "./PreviewTransport";
import { PostActions } from "./PostActions";

class ReadTimeline extends Query.InfiniteService<ReadTimeline>()(
  "client/ReadTimeline",
  {
    page: getTimeline.output.schema,
    items: (page) => page.posts,
    key: (post) => post.uri,
    cursor: Schema.String,
    next: (page) => Option.fromNullishOr(page.cursor),
    error: Schema.String,
    staleTime: "1 second",
    // A refresh replaces all visible pages. Space it by the number of reads.
    refetchInterval: (result) =>
      AsyncResult.isSuccess(result) ? result.value.length * 1000 : "1 second",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      XrpcClient,
      (xrpc) => (_args, cursor) =>
        xrpc
          .query(getTimeline, {
            origin: appViewOrigin,
            params: Option.isSome(cursor) ? { cursor: cursor.value } : {},
          })
          .pipe(
            browserRequest({ cache: "no-store" }),
            Effect.provideService(FetchHttpClient.Fetch, previewFetch),
            Effect.timeout("5 seconds"),
            Effect.mapError(() => "Couldn’t load the AppView timeline."),
          ),
    ),
  );
}

const dateLabel = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

const Message = UiSchema.TaggedEnum({ LoadOlder: {} });

const TimelineComponent = Html.component({
  name: "Timeline",
  props: Schema.Struct({ accountDid: Schema.NullOr(Schema.String) }),
  model: Schema.Null,
  message: Message,
  queries: { posts: { query: ReadTimeline, args: () => ({}) } },
});

const postList = TimelineComponent.fragment(
  (h, posts: ReadonlyArray<TimelinePost>) =>
    posts.length === 0
      ? h.p.class("empty").children("No indexed posts yet.")
      : h.ol
          .class("posts")
          .attr("aria-label", "Indexed posts")
          .children(
            Arr.map(posts, (post) => {
              return h.li
                .key(post.uri)
                .children(
                  h.article
                    .attr("aria-label", post.author + " post")
                    .children(
                      h.div
                        .class("post-header")
                        .children(
                          h.strong.class("post-author").children(post.author),
                          h.time
                            .attr("datetime", post.createdAt)
                            .children(
                              dateLabel.format(Date.parse(post.createdAt)),
                            ),
                        ),
                      h.p.class("post-text").children(post.text),
                      h.code.class("post-uri").children(post.uri),
                      h.props.accountDid === post.author &&
                        PostActions(h, { key: post.uri, props: { post } }),
                    ),
                );
            }),
          ),
);

const pagedPosts = TimelineComponent.fragment(
  (h, { items, more }: Component.InfiniteData<typeof ReadTimeline>) => {
    const loading = Predicate.isTagged(more, "Loading");

    return h.div.children(
      postList(h, items),
      Predicate.isTagged(more, "Failed") &&
        h.p.class("error").attr("role", "status").children(more.error),
      !Predicate.isTagged(more, "End") &&
        h.button
          .class("load-older")
          .attr("type", "button")
          .disabled(loading)
          .on("click", Message.LoadOlder())
          .children(loading ? "Loading…" : "Load older posts"),
    );
  },
);

export const Timeline = TimelineComponent.make({
  init: () => null,
  update: { LoadOlder: ($) => $.set(null).loadMore("posts") },
  view: (h) =>
    AsyncResult.match(h.queries.posts, {
      onInitial: () =>
        h.p.class("empty").attr("role", "status").children("Loading timeline…"),
      onSuccess: ({ value }) => pagedPosts(h, value),
      onFailure: ({ previousSuccess }) =>
        h.div(
          h.p
            .class("error")
            .attr("role", "status")
            .children("Couldn’t load the AppView timeline. Retrying…"),
          Option.match(previousSuccess, {
            onNone: () => null,
            onSome: ({ value }) => pagedPosts(h, value),
          }),
        ),
    }),
}).pipe(
  Component.provide(ReadTimeline.layer.pipe(Layer.provide(BrowserXrpc)), {
    server: false,
  }),
);
