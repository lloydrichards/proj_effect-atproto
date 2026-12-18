import { Array as Arr, Effect, Schema, String as Text } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { BrowserLogin, SessionAccount } from "./BrowserLogin";
import { accounts } from "./services";

const Message = UiSchema.TaggedEnum({
  SwitchedAccount: { handle: Schema.String },
  ClickedSignIn: {},
  SelectedSession: { account: Schema.NullOr(SessionAccount) },
  EditedPost: { text: Schema.String },
  SubmittedPost: {},
  AcceptedPost: { uri: Schema.String },
  Failed: { reason: Schema.String },
});

const Action = UiSchema.TaggedEnum({
  Restore: {},
  Select: { handle: Schema.String },
  SignIn: { handle: Schema.String },
  Publish: { handle: Schema.String, text: Schema.String },
});

class Compose extends Command.Service<Compose>()("client/Compose", {
  args: { action: Action },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      BrowserLogin,
      (login) =>
        ({ action }) =>
          Action.match(action, {
            Restore: () =>
              login.restore.pipe(
                Effect.map((account) => Message.SelectedSession({ account })),
              ),
            Select: ({ handle }) =>
              login
                .select(handle)
                .pipe(
                  Effect.map((selected) =>
                    Message.SelectedSession({ account: selected }),
                  ),
                ),
            SignIn: ({ handle }) =>
              login
                .begin(handle)
                .pipe(Effect.as(Message.SelectedSession({ account: null }))),
            Publish: ({ handle, text }) =>
              login
                .publish(handle, text)
                .pipe(Effect.map(({ uri }) => Message.AcceptedPost({ uri }))),
          }).pipe(
            Effect.catch((reason) =>
              Effect.succeed(Message.Failed({ reason })),
            ),
          ),
    ),
  );
}

const Events = UiSchema.TaggedEnum({
  ChangedAccount: { did: Schema.NullOr(Schema.String) },
});

const Notice = UiSchema.TaggedEnum({
  Accepted: { uri: Schema.String },
  Failed: { reason: Schema.String },
});

const ComposerComponent = Html.component({
  name: "Composer",
  model: Schema.Struct({
    handle: Schema.String,
    signedIn: Schema.Boolean,
    draft: Schema.String,
    pending: Schema.Boolean,
    notice: Schema.NullOr(Notice),
  }),
  message: Message,
  events: Events,
}).make({
  init: ($) =>
    $.set({
      handle: accounts[0].handle,
      signedIn: false,
      draft: "",
      pending: true,
      notice: null,
    }).run(Compose.make({ action: Action.Restore() })),
  update: {
    SwitchedAccount: ($, { handle }) =>
      $.model.pending || $.model.handle === handle
        ? $.model
        : $.evolve({
            handle,
            notice: null,
            signedIn: false,
            pending: true,
          })
            .emit(Events.ChangedAccount({ did: null }))
            .run(Compose.make({ action: Action.Select({ handle }) })),
    ClickedSignIn: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, notice: null }).run(
            Compose.make({ action: Action.SignIn({ handle: $.model.handle }) }),
          ),
    SelectedSession: ($, { account }) =>
      $.evolve({
        handle: account?.handle ?? $.model.handle,
        signedIn: account !== null,
        pending: false,
      }).emit(Events.ChangedAccount({ did: account?.did ?? null })),
    EditedPost: ($, { text }) => $.evolve({ draft: text }),
    SubmittedPost: ($) => {
      if ($.model.pending || !$.model.signedIn) return $.model;
      const text = Text.trim($.model.draft);

      if (text === "")
        return $.evolve({
          notice: Notice.Failed({ reason: "Enter some text to publish." }),
        });

      return $.evolve({ pending: true, notice: null }).run(
        Compose.make({
          action: Action.Publish({ handle: $.model.handle, text }),
        }),
      );
    },
    AcceptedPost: ($, { uri }) =>
      $.evolve({ draft: "", pending: false, notice: Notice.Accepted({ uri }) }),
    Failed: ($, { reason }) =>
      $.evolve({ pending: false, notice: Notice.Failed({ reason }) }),
  },
  view: (h, model) =>
    h.div.class("composer").children(
      h.div
        .class("account-picker")
        .attr("role", "group")
        .attr("aria-label", "Publish as")
        .children(
          Arr.map(accounts, ({ handle }) =>
            h.button
              .key(handle)
              .attrs({
                type: "button",
                "aria-pressed": handle === model.handle ? "true" : "false",
              })
              .disabled(model.pending)
              .on("click", Message.SwitchedAccount({ handle }))
              .children(handle),
          ),
        ),
      h.div.class("sign-in").children(
        model.signedIn &&
          h.p.attr("role", "status").children("Signed in as " + model.handle),
        h.button
          .class(model.signedIn ? "secondary" : "primary")
          .attr("type", "button")
          .disabled(model.pending)
          .on("click", Message.ClickedSignIn())
          .children(
            model.signedIn ? "Sign in again" : "Sign in as " + model.handle,
          ),
      ),
      model.signedIn &&
        h.form
          .attrs({ method: "post" })
          .on("submit", Message.SubmittedPost())
          .children(
            h.label.attr("for", "draft").children("Post text"),
            h.textarea
              .attrs({ id: "draft", rows: "4", required: "" })
              .value(model.draft)
              .disabled(model.pending)
              .on("input", ({ value }) => Message.EditedPost({ text: value })),
            h.button
              .class("primary")
              .attr("type", "submit")
              .disabled(model.pending)
              .children(model.pending ? "Publishing…" : "Publish post"),
          ),
      model.notice !== null &&
        Notice.match(model.notice, {
          Accepted: ({ uri }) =>
            h.div
              .class("notice")
              .attr("role", "status")
              .children(
                h.p("Accepted by the PDS for " + model.handle + "."),
                h.code(uri),
              ),
          Failed: ({ reason }) =>
            h.p.class("error").attr("role", "alert").children(reason),
        }),
    ),
});

export const Composer = ComposerComponent.pipe(
  Component.provide(Compose.layer, {
    server: false,
  }),
);
