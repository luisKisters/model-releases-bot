import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("poll public model release sources", { minutes: 5 }, internal.polling.pollDueSources);
crons.interval(
  "prepare and deliver approved model releases",
  { minutes: 5 },
  internal.delivery.processApprovedReleaseDeliveries,
);

export default crons;
