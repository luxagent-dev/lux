import { HOSTED_MARKUP_PERCENT } from "../src/pricing.ts";
import {
  limits,
  plans,
  pricingExample,
  pricingRates,
} from "./pricing-content.ts";
import PricingRates from "./pricing-rates";
import styles from "./pricing.module.css";

// Shows the text between backticks as code.
const withCode = (text: string) =>
  text
    .split("`")
    .map((part, index) => (index % 2 ? <code key={part}>{part}</code> : part));

export default function Pricing() {
  const now = Date.now();
  const example = pricingExample(now);
  return (
    <>
      <div className={styles.plans}>
        {plans.map((plan, index) => (
          <section
            key={plan.id}
            className={styles.plan}
            aria-labelledby={plan.id}
          >
            <div>
              <h2 id={plan.id}>{plan.title}</h2>
              <p className={styles.muted}>{plan.where}</p>
            </div>
            <p className={styles.price}>{plan.price}</p>
            <ul>
              {plan.points.map((point) => (
                <li key={point}>{withCode(point)}</li>
              ))}
            </ul>
            <a
              className={index ? styles.secondary : styles.primary}
              href={plan.action.href}
            >
              {plan.action.label}
            </a>
          </section>
        ))}
      </div>

      <section aria-labelledby="example">
        <h2 id="example">{example.title}</h2>
        <p>{example.text}</p>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>
                <span className={styles.hidden}>Cost</span>
              </th>
              <th>Your key</th>
              <th>Lux credits</th>
            </tr>
          </thead>
          <tbody>
            {example.rows.map(({ name, key, credits }) => (
              <tr
                key={name}
                className={name === "Total" ? styles.total : undefined}
              >
                <td>{name}</td>
                <td>{key}</td>
                <td>{credits}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <PricingRates
        rates={pricingRates(now)}
        markupPercent={HOSTED_MARKUP_PERCENT}
      />

      <section aria-labelledby="limits">
        <h2 id="limits">{limits.title}</h2>
        <dl className={styles.faq}>
          {limits.questions.map(({ question, answer, fields }) => (
            <div key={question}>
              <dt>{question}</dt>
              <dd>
                {answer}
                {fields && (
                  <div
                    className={styles.fields}
                    role="img"
                    aria-label={fields
                      .map(([name, value]) => `${name}: ${value}.`)
                      .join(" ")}
                  >
                    {fields.map(([name, value]) => (
                      <div
                        key={name}
                        className={styles.field}
                        aria-hidden="true"
                      >
                        <span>{name}</span>
                        <span className={styles.value}>{value}</span>
                      </div>
                    ))}
                  </div>
                )}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <div className={styles.cta}>
        <a className={styles.primary} href="/sign-up">
          Create an account
        </a>
        <span className={styles.muted}>
          Questions? <a href="/support">Contact support</a>
        </span>
      </div>
    </>
  );
}
