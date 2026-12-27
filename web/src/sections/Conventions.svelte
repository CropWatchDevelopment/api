<script lang="ts">
  import { CwCard } from '@cropwatchdevelopment/cwui';
</script>

<section id="conventions" class="section">
  <span class="eyebrow">Conventions</span>
  <h2 class="section__title">Working with the API</h2>

  <div class="grid grid--3" style="margin-top: var(--cw-space-6)">
    <CwCard title="Versioning">
      All routes are served under <code>/v1</code> (URI versioning). Treat the prefix as required.
    </CwCard>
    <CwCard title="Pagination">
      List endpoints accept <code>skip</code> and <code>take</code>; device listings cap
      <code>take</code> at 1000.
    </CwCard>
    <CwCard title="Time ranges">
      Telemetry takes <code>start</code>/<code>end</code> as ISO 8601 plus an optional IANA
      <code>timezone</code>. Omit them for the last 24 hours.
    </CwCard>
    <CwCard title="Rate limits">
      Each user can make 300 requests in 10 seconds and 600 in a minute to one endpoint, and has up
      to 3,000 calls across all of them. 50 calls are added every 15 minutes. Users who were given
      access to the same customer's sensors share one count. Over a limit, the API answers
      <code>429</code>.
    </CwCard>
    <CwCard title="How often to ask for data">
      Use one timer that runs every 10 minutes, and get all devices with one call. Sensors send
      data about every 10 minutes, so asking more often returns the same reading. Building with an AI? Give
      it <a href="/plan">the plan</a> first.
    </CwCard>
    <CwCard title="Errors">
      Standard NestJS error envelopes — a JSON body with <code>statusCode</code>,
      <code>error</code> and <code>message</code>.
    </CwCard>
    <CwCard title="Transport">
      Serve over TLS in production and send credentials per request; never embed keys in
      client-side apps.
    </CwCard>
  </div>
</section>
