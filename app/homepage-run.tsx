import styles from "./homepage.module.css";

const origin = "https://staging.example.com";

export function HomepageStory() {
  return (
    <div className={styles.story}>
      <section
        className={styles.card}
        id="how-it-works"
        aria-labelledby="workflow-title"
      >
        <h2 id="workflow-title">How it works</h2>
        <p className={styles.intro}>
          This is a recorded run. Give Lux a URL and a task, then review the
          bugs it can prove.
        </p>
        <dl className={styles.assignment}>
          <div className={styles.assignmentItem}>
            <dt>Application URL</dt>
            <dd>{origin}</dd>
          </div>
          <div className={styles.assignmentItem}>
            <dt>Assignment</dt>
            <dd>Test login, password reset, and account settings.</dd>
          </div>
          <div className={styles.assignmentItem}>
            <dt>Test account</dt>
            <dd>Provided for pages that require sign-in.</dd>
          </div>
          <div className={styles.assignmentItem}>
            <dt>Allowed for this run</dt>
            <dd>
              <ul className={styles.scopeList}>
                <li>GET, POST /login · Session</li>
                <li>GET, POST /account/* · Test</li>
              </ul>
            </dd>
          </div>
        </dl>

        <div className={styles.run}>
          <div className={styles.runBar}>
            <div className={styles.runStatus} aria-live="polite">
              <span className={`${styles.layer} ${styles.statusReady}`}>
                <span className={styles.statusDot} data-phase="ready" />
                Ready
                <span className={styles.runMeta}>
                  0 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status1}`}>
                <span className={styles.statusDot} data-phase="exploring" />
                Exploring
                <span className={styles.runMeta}>
                  3 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status2}`}>
                <span className={styles.statusDot} data-phase="exploring" />
                Exploring
                <span className={styles.runMeta}>
                  8 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status3}`}>
                <span className={styles.statusDot} data-phase="exploring" />
                Exploring
                <span className={styles.runMeta}>
                  14 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status4}`}>
                <span className={styles.statusDot} data-phase="exploring" />
                Exploring
                <span className={styles.runMeta}>
                  19 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status5}`}>
                <span className={styles.statusDot} data-phase="exploring" />
                Exploring
                <span className={styles.runMeta}>
                  21 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status6}`}>
                <span className={styles.statusDot} data-phase="verifying" />
                Verifying
                <span className={styles.runMeta}>
                  22 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status7}`}>
                <span className={styles.statusDot} data-phase="verifying" />
                Verifying
                <span className={styles.runMeta}>
                  28 of 100 actions · 20-minute limit
                </span>
              </span>
              <span className={`${styles.layer} ${styles.status8}`}>
                <span className={styles.statusDot} data-phase="confirmed" />
                Confirmed
                <span className={styles.runMeta}>
                  28 of 100 actions · 20-minute limit
                </span>
              </span>
            </div>
            <input
              id="lux-run-play"
              className={styles.playToggle}
              type="checkbox"
              aria-label="Watch this recorded run"
            />
            <label htmlFor="lux-run-play" className={styles.secondary}>
              <span className={styles.watchLabel}>Watch this run</span>
              <span className={styles.stopLabel}>Stop</span>
            </label>
          </div>

          <div className={styles.browser} aria-hidden="true">
            <div className={styles.urlBar}>
              <span className={`${styles.layer} ${styles.urlReady}`}>
                <span className={styles.url}>{origin}/login</span>
              </span>
              <span className={`${styles.layer} ${styles.url1}`}>
                <span className={styles.url}>{origin}/login</span>
              </span>
              <span className={`${styles.layer} ${styles.url2}`}>
                <span className={styles.url}>{origin}/login</span>
              </span>
              <span className={`${styles.layer} ${styles.url3}`}>
                <span className={styles.url}>{origin}/account/password</span>
              </span>
              <span className={`${styles.layer} ${styles.url4}`}>
                <span className={styles.url}>{origin}/login</span>
              </span>
              <span className={`${styles.layer} ${styles.url5}`}>
                <span className={styles.url}>{origin}/account</span>
              </span>
              <span className={`${styles.layer} ${styles.url6}`}>
                <span className={styles.url}>{origin}/login</span>
              </span>
              <span className={`${styles.layer} ${styles.url7}`}>
                <span className={styles.url}>{origin}/account</span>
              </span>
              <span className={`${styles.layer} ${styles.url8}`}>
                <span className={styles.url}>{origin}/account</span>
              </span>
            </div>
            <div className={styles.screens}>
              <div className={`${styles.layer} ${styles.screenReady}`}>
                <LoginScreen email="" filled={false} />
              </div>
              <div className={`${styles.layer} ${styles.screen1}`}>
                <LoginScreen email="" filled={false} />
              </div>
              <div className={`${styles.layer} ${styles.screen2}`}>
                <LoginScreen email="customer@example.com" filled />
              </div>
              <div className={`${styles.layer} ${styles.screen3}`}>
                <PasswordScreen />
              </div>
              <div className={`${styles.layer} ${styles.screen4}`}>
                <LoginScreen email="customer@example.com" filled />
              </div>
              <div className={`${styles.layer} ${styles.screen5}`}>
                <AccountScreen />
              </div>
              <div className={`${styles.layer} ${styles.screen6}`}>
                <LoginScreen email="" filled={false} />
              </div>
              <div className={`${styles.layer} ${styles.screen7}`}>
                <AccountScreen />
              </div>
              <div className={`${styles.layer} ${styles.screen8}`}>
                <AccountScreen />
              </div>
            </div>
          </div>

          <p className={styles.activityEmpty}>
            Start the run to see what the agent does.
          </p>
          <ol className={styles.activity}>
            <li className={styles.line1}>Opened the login page.</li>
            <li className={styles.line2}>Signed in with the test account.</li>
            <li className={styles.line3}>Submitted a password change.</li>
            <li className={styles.line4}>
              Signed in again with the previous password.
            </li>
            <li className={styles.line5}>
              Finding awaiting verification: Password reset still accepts the
              previous password.
            </li>
            <li className={styles.line6}>
              Started an independent verifier with a new session.
            </li>
            <li className={styles.line7}>
              The verifier reproduced the same failure.
            </li>
            <li className={styles.line8}>
              Finding confirmed: Password reset still accepts the previous
              password.
            </li>
          </ol>
        </div>
      </section>

      <section
        className={`${styles.card} ${styles.finding}`}
        aria-labelledby="finding-title"
        id="finding"
      >
        <div className={styles.findingReady}>
          <p className={styles.findingStatus}>
            <span className={styles.statusDot} data-phase="ready" />
            No finding yet
          </p>
          <h2 id="finding-title">Waiting for a confirmed finding</h2>
          <p className={styles.intro}>
            Findings appear after the recorded evidence passes verification. The
            explorer can propose a bug. A separate verifier has to reproduce it
            with a fresh identity before Lux confirms it.
          </p>
        </div>
        <div className={styles.findingCandidate}>
          <p className={styles.findingStatus}>
            <span className={styles.statusDot} data-phase="verifying" />
            Awaiting verification
          </p>
          <h2>Password reset still accepts the previous password</h2>
          <FindingFacts verification="A verifier is replaying the saved steps with a new session." />
        </div>
        <div className={styles.findingConfirmed}>
          <p className={styles.findingStatus}>
            <span className={styles.statusDot} data-phase="confirmed" />
            Confirmed
          </p>
          <h2>Password reset still accepts the previous password</h2>
          <FindingFacts verification="An independent verifier reproduced the same failure with a fresh identity." />
          <div className={styles.evidence}>
            <input
              id="lux-evidence-screenshot"
              className={styles.evidenceToggle}
              type="radio"
              name="lux-evidence"
              defaultChecked
            />
            <input
              id="lux-evidence-network"
              className={styles.evidenceToggle}
              type="radio"
              name="lux-evidence"
            />
            <div className={styles.evidenceNav}>
              <label
                htmlFor="lux-evidence-screenshot"
                className={`${styles.evidenceTab} ${styles.shotTab}`}
              >
                Screenshot
              </label>
              <label
                htmlFor="lux-evidence-network"
                className={`${styles.evidenceTab} ${styles.netTab}`}
              >
                Network
              </label>
            </div>
            <div className={styles.screenshotEvidence}>
              <div className={styles.browser}>
                <div className={styles.urlBar}>
                  <span className={styles.url}>{origin}/account</span>
                </div>
                <AccountScreen />
              </div>
            </div>
            <ul className={styles.network}>
              <li>
                <span>POST /account/password</span>
                <span>200</span>
              </li>
              <li>
                <span>POST /login</span>
                <span>200</span>
              </li>
              <li>
                <span>GET /account</span>
                <span>200</span>
              </li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}

function FindingFacts({ verification }: { verification: string }) {
  return (
    <dl className={styles.facts}>
      <div>
        <dt>Surface</dt>
        <dd>POST /account/password</dd>
      </div>
      <div>
        <dt>Expected</dt>
        <dd>
          After a successful password change, the previous password must not
          sign the customer in.
        </dd>
      </div>
      <div>
        <dt>Actual</dt>
        <dd>
          A new session authenticated with the previous password and reached
          /account.
        </dd>
      </div>
      <div>
        <dt>Verification</dt>
        <dd>{verification}</dd>
      </div>
    </dl>
  );
}

function LoginScreen({ email, filled }: { email: string; filled: boolean }) {
  return (
    <div className={styles.app}>
      <p className={styles.appHeading}>Sign in</p>
      <div className={styles.appField}>
        <span>Email</span>
        <span className={email ? styles.appValue : styles.appEmpty}>
          {email || "Email"}
        </span>
      </div>
      <div className={styles.appField}>
        <span>Password</span>
        <span className={filled ? styles.appValue : styles.appEmpty}>
          {filled ? "••••••••" : "Password"}
        </span>
      </div>
      <span className={styles.appButton}>Continue</span>
    </div>
  );
}

function PasswordScreen() {
  return (
    <div className={styles.app}>
      <p className={styles.appHeading}>Change password</p>
      <div className={styles.appField}>
        <span>Current password</span>
        <span className={styles.appValue}>••••••••</span>
      </div>
      <div className={styles.appField}>
        <span>New password</span>
        <span className={styles.appValue}>••••••••</span>
      </div>
      <span className={styles.appButton}>Save password</span>
    </div>
  );
}

function AccountScreen() {
  return (
    <div className={styles.app}>
      <p className={styles.appHeading}>Account</p>
      <p className={styles.appBody}>
        You are signed in as customer@example.com.
      </p>
      <p className={styles.appBody}>Password last changed just now.</p>
    </div>
  );
}
