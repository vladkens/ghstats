use std::fmt::{self, Write};

use chrono::{SecondsFormat, Utc};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::field::RecordFields;
use tracing_subscriber::fmt::format::{self, FormatEvent, FormatFields};
use tracing_subscriber::fmt::{FmtContext, FormattedFields};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::{EnvFilter, Registry};

pub fn init_logger() {
  let subscriber = Registry::default()
    .with(
      EnvFilter::builder()
        .with_default_directive(tracing::Level::INFO.into())
        .from_env_lossy()
        .add_directive("tokio_cron_scheduler=warn".parse().unwrap()),
    )
    .with(tracing_subscriber::fmt::layer().event_format(LogfmtEvent).fmt_fields(LogfmtFields));

  tracing::dispatcher::set_global_default(tracing::Dispatch::new(subscriber))
    .expect("failed to set global logger");
}

/// Formats a value with `Debug::fmt` through `Display`, so `-Zfmt-debug=none` does not erase it:
/// that flag makes `{:?}` format strings no-ops, but leaves explicit `Debug` impls intact.
struct DebugAsDisplay<'a, D: fmt::Debug + ?Sized>(&'a D);

impl<D: fmt::Debug + ?Sized> fmt::Display for DebugAsDisplay<'_, D> {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    fmt::Debug::fmt(self.0, f)
  }
}

fn need_quote(ch: char) -> bool {
  ch <= ' ' || matches!(ch, '=' | '"')
}

struct Serializer<W> {
  writer: W,
  writing_first_entry: bool,
}

impl<W: fmt::Write> Serializer<W> {
  fn new(writer: W) -> Self {
    Self { writer, writing_first_entry: true }
  }

  fn write_key(&mut self, key: &str) -> fmt::Result {
    if !self.writing_first_entry {
      self.writer.write_char(' ')?;
    }
    self.writing_first_entry = false;

    let mut chars = key.chars().filter(|&ch| !need_quote(ch)).peekable();
    if chars.peek().is_none() {
      return Err(fmt::Error);
    }

    for c in chars {
      self.writer.write_char(c)?;
    }
    Ok(())
  }

  fn write_entry(&mut self, key: &str, value: &str) -> fmt::Result {
    self.write_key(key)?;
    self.writer.write_char('=')?;
    self.write_value(value)
  }

  fn write_value(&mut self, value: &str) -> fmt::Result {
    if value.chars().any(need_quote) {
      self.writer.write_char('"')?;
      write!(self.writer, "{}", value.escape_debug())?;
      self.writer.write_char('"')
    } else {
      self.writer.write_str(value)
    }
  }

  fn write_debug_entry<D: fmt::Debug + ?Sized>(&mut self, key: &str, value: &D) -> fmt::Result {
    self.write_key(key)?;
    self.writer.write_char('=')?;
    write!(self.writer, "{}", DebugAsDisplay(value))
  }
}

struct Visitor<'a, W> {
  serializer: &'a mut Serializer<W>,
  state: fmt::Result,
  debug_fmt_buffer: String,
}

impl<'a, W: fmt::Write> Visitor<'a, W> {
  fn new(serializer: &'a mut Serializer<W>) -> Self {
    Self { serializer, state: Ok(()), debug_fmt_buffer: String::new() }
  }

  fn record_no_quote(&mut self, field: &Field, value: &(impl fmt::Debug + ?Sized)) {
    if self.state.is_ok() {
      self.state = self.serializer.write_debug_entry(field.name(), value);
    }
  }
}

impl<W: fmt::Write> Visit for Visitor<'_, W> {
  fn record_f64(&mut self, field: &Field, value: f64) {
    self.record_no_quote(field, &value);
  }

  fn record_i64(&mut self, field: &Field, value: i64) {
    self.record_no_quote(field, &value);
  }

  fn record_u64(&mut self, field: &Field, value: u64) {
    self.record_no_quote(field, &value);
  }

  fn record_bool(&mut self, field: &Field, value: bool) {
    self.record_no_quote(field, &value);
  }

  fn record_str(&mut self, field: &Field, value: &str) {
    if self.state.is_ok() {
      self.state = self.serializer.write_entry(field.name(), value);
    }
  }

  fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
    if self.state.is_ok() {
      self.record_debug(field, &format_args!("{}", value));
    }
  }

  fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
    if self.state.is_ok() {
      self.debug_fmt_buffer.clear();
      let _ = write!(self.debug_fmt_buffer, "{}", DebugAsDisplay(value));
      self.state = self.serializer.write_entry(field.name(), &self.debug_fmt_buffer);
    }
  }
}

fn timestamp() -> String {
  let ts = Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true);
  let Some((head, tail)) = ts.split_once('.') else {
    return ts;
  };

  let frac = tail.trim_end_matches('Z').trim_end_matches('0');
  if frac.is_empty() { format!("{head}Z") } else { format!("{head}.{frac}Z") }
}

fn write_event_header<W: fmt::Write>(
  serializer: &mut Serializer<W>,
  event: &Event<'_>,
) -> fmt::Result {
  serializer.write_entry("ts", &timestamp())?;
  let level = match *event.metadata().level() {
    tracing::Level::ERROR => "error",
    tracing::Level::WARN => "warn",
    tracing::Level::INFO => "info",
    tracing::Level::DEBUG => "debug",
    tracing::Level::TRACE => "trace",
  };
  serializer.write_entry("level", level)
}

struct LogfmtEvent;

impl<S, N> FormatEvent<S, N> for LogfmtEvent
where
  S: Subscriber + for<'a> LookupSpan<'a>,
  N: for<'a> FormatFields<'a> + 'static,
{
  fn format_event(
    &self,
    ctx: &FmtContext<'_, S, N>,
    mut writer: format::Writer<'_>,
    event: &Event<'_>,
  ) -> fmt::Result {
    {
      let mut serializer = Serializer::new(&mut writer);
      write_event_header(&mut serializer, event)?;

      let mut visitor = Visitor::new(&mut serializer);
      event.record(&mut visitor);
      visitor.state?;
    }

    // Span fields follow event fields, e.g. method and uri from the trace layer's span.
    if let Some(leaf_span) = ctx.lookup_current() {
      for span in leaf_span.scope().from_root() {
        let ext = span.extensions();
        let data = ext
          .get::<FormattedFields<N>>()
          .expect("Unable to find FormattedFields in extensions; this is a bug");

        if !data.is_empty() {
          write!(writer, " ")?;
          write!(writer, "{}", data)?;
        }
      }
    }

    writeln!(writer)
  }
}

struct LogfmtFields;

impl<'writer> FormatFields<'writer> for LogfmtFields {
  fn format_fields<R: RecordFields>(
    &self,
    mut writer: format::Writer<'writer>,
    fields: R,
  ) -> fmt::Result {
    let mut serializer = Serializer::new(&mut writer);
    let mut visitor = Visitor::new(&mut serializer);
    fields.record(&mut visitor);
    visitor.state
  }
}

#[cfg(test)]
mod tests {
  use std::io;
  use std::sync::{Arc, Mutex};

  use axum::http::Version;
  use tracing::info_span;
  use tracing::subscriber::with_default;
  use tracing_subscriber::fmt::MakeWriter;

  use super::*;

  #[derive(Clone)]
  struct MockWriter(Arc<Mutex<Vec<u8>>>);

  impl MockWriter {
    fn new() -> Self {
      Self(Arc::new(Mutex::new(Vec::new())))
    }

    fn get(&self) -> String {
      String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
  }

  impl io::Write for MockWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
      self.0.lock().unwrap().write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
      self.0.lock().unwrap().flush()
    }
  }

  impl<'a> MakeWriter<'a> for MockWriter {
    type Writer = MockWriter;

    fn make_writer(&'a self) -> Self::Writer {
      self.clone()
    }
  }

  fn subscriber(writer: MockWriter) -> impl Subscriber + Send + Sync + 'static {
    tracing_subscriber::fmt::Subscriber::builder()
      .event_format(LogfmtEvent)
      .fmt_fields(LogfmtFields)
      .with_writer(writer)
      .finish()
  }

  #[test]
  fn logs_message_and_event_fields_as_logfmt() {
    let mock = MockWriter::new();
    with_default(subscriber(mock.clone()), || {
      tracing::info!(
        answer = 42,
        ok = true,
        ratio = 1.5,
        name = "o/r",
        shown = %7,
        debugged = ?Version::HTTP_11,
        "hello {}",
        "world"
      );
    });

    let line = mock.get();
    let line = line.trim_end();
    assert!(line.starts_with("ts="), "{line}");
    assert!(line.contains(" level=info "), "{line}");
    assert!(line.contains("message=\"hello world\""), "{line}");
    assert!(line.contains("answer=42"), "{line}");
    assert!(line.contains("ok=true"), "{line}");
    assert!(line.contains("ratio=1.5"), "{line}");
    assert!(line.contains("name=o/r"), "{line}");
    assert!(line.contains("shown=7"), "{line}");
    assert!(line.contains("debugged=HTTP/1.1"), "{line}");
    assert!(!line.contains("target="), "{line}");
  }

  #[test]
  fn logs_span_fields_after_event_fields() {
    let mock = MockWriter::new();
    with_default(subscriber(mock.clone()), || {
      let span = info_span!("request", method = %"GET", uri = %"/", version = ?Version::HTTP_11);
      let _entered = span.enter();
      tracing::info!(latency = %"1 ms", status = 200, "finished processing request");
    });

    let line = mock.get();
    let line = line.trim_end();
    let positions: Vec<usize> = [
      "message=\"finished processing request\"",
      "latency=\"1 ms\"",
      "status=200",
      "method=GET",
      "uri=/",
      "version=HTTP/1.1",
    ]
    .into_iter()
    .map(|part| line.find(part).unwrap_or_else(|| panic!("missing {part} in {line}")))
    .collect();
    assert!(positions.windows(2).all(|pair| pair[0] < pair[1]), "{line}");
    assert!(!line.contains("span="), "{line}");
  }

  #[test]
  fn escapes_values_like_logfmt() {
    let mock = MockWriter::new();
    with_default(subscriber(mock.clone()), || {
      tracing::info!(bad = "a b", quoted = "a\"b", "line\nbreak");
    });

    let line = mock.get();
    assert!(line.contains("message=\"line\\nbreak\""), "{line}");
    assert!(line.contains("bad=\"a b\""), "{line}");
    assert!(line.contains("quoted=\"a\\\"b\""), "{line}");
  }
}
