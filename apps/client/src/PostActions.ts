import { TimelinePost } from "@repo/domain/Timeline";
import { Effect, Predicate, Schema, String as Text } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { BrowserLogin } from "./BrowserLogin";

const Draft = UiSchema.TaggedEnum({
  Edit: { post: TimelinePost, text: Schema.String },
  Delete: { post: TimelinePost },
});

const Message = UiSchema.TaggedEnum({
  OpenEdit: {},
  OpenDelete: {},
  ChangeText: { text: Schema.String },
  Cancel: {},
  Submit: {},
  Saved: { notice: Schema.String },
  Failed: { reason: Schema.String },
});

class MutatePost extends Command.Service<MutatePost>()("client/MutatePost", {
  args: { draft: Draft },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      BrowserLogin,
      (login) =>
        ({ draft }) =>
          Draft.match(draft, {
            Edit: ({ post, text }) =>
              login
                .edit(post, text)
                .pipe(
                  Effect.as(
                    Message.Saved({ notice: "Edit accepted by the PDS." }),
                  ),
                ),
            Delete: ({ post }) =>
              login
                .remove(post)
                .pipe(
                  Effect.as(
                    Message.Saved({ notice: "Deletion accepted by the PDS." }),
                  ),
                ),
          }).pipe(
            Effect.catch((reason) =>
              Effect.succeed(Message.Failed({ reason })),
            ),
          ),
    ),
  );
}

/** Edit or remove one of the signed-in account's timeline posts. */
export const PostActions = Html.component({
  name: "PostActions",
  props: Schema.Struct({ post: TimelinePost }),
  model: Schema.Struct({
    draft: Schema.NullOr(Draft),
    pending: Schema.Boolean,
    notice: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  message: Message,
})
  .make({
    init: () => ({ draft: null, pending: false, notice: null, error: null }),
    update: {
      OpenEdit: ($) =>
        $.evolve({
          draft: Draft.Edit({ post: $.props.post, text: $.props.post.text }),
          notice: null,
          error: null,
        }),
      OpenDelete: ($) =>
        $.evolve({
          draft: Draft.Delete({ post: $.props.post }),
          notice: null,
          error: null,
        }),
      ChangeText: ($, { text }) =>
        Predicate.isTagged($.model.draft, "Edit")
          ? $.evolve({ draft: Draft.Edit({ post: $.model.draft.post, text }) })
          : $.model,
      Cancel: ($) => $.evolve({ draft: null, error: null }),
      Submit: ($) => {
        const { draft, pending } = $.model;

        if (draft === null || pending) return $.model;

        if (Predicate.isTagged(draft, "Edit") && Text.trim(draft.text) === "")
          return $.evolve({ error: "Enter some text for the post." });

        return $.evolve({ pending: true, error: null }).run(
          MutatePost.make({ draft }),
        );
      },
      Saved: ($, { notice }) =>
        $.evolve({ pending: false, draft: null, notice }),
      Failed: ($, { reason }) => $.evolve({ pending: false, error: reason }),
    },
    view: (h, { draft, pending, notice, error }) =>
      h.div.class("post-actions").children(
        draft === null
          ? h.div
              .class("post-buttons")
              .children(
                h.button
                  .attr("type", "button")
                  .on("click", Message.OpenEdit())
                  .children("Edit post"),
                h.button
                  .attr("type", "button")
                  .on("click", Message.OpenDelete())
                  .children("Delete post"),
              )
          : h.form
              .attr("method", "post")
              .on("submit", Message.Submit())
              .children(
                Draft.match(draft, {
                  Edit: ({ text }) =>
                    h.label.children(
                      "Edit post text",
                      h.textarea
                        .value(text)
                        .disabled(pending)
                        .on("input", ({ value }) =>
                          Message.ChangeText({ text: value }),
                        ),
                    ),
                  Delete: () => h.p("Delete this post?"),
                }),
                h.div.class("post-buttons").children(
                  h.button
                    .attr("type", "submit")
                    .disabled(pending)
                    .children(
                      Predicate.isTagged(draft, "Edit")
                        ? "Save edit"
                        : "Confirm delete",
                    ),
                  h.button
                    .attr("type", "button")
                    .disabled(pending)
                    .on("click", Message.Cancel())
                    .children("Cancel"),
                ),
              ),
        notice !== null && h.p.attr("role", "status").children(notice),
        error !== null &&
          h.p.class("error").attr("role", "alert").children(error),
      ),
  })
  .pipe(Component.provide(MutatePost.layer, { server: false }));
