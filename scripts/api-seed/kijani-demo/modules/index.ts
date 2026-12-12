import type { DemoModule } from "./types";
import people from "./people";
import fees from "./fees";
import timetable from "./timetable";
import exams from "./exams";
import classroom from "./classroom";
import announcements from "./announcements";
import activities from "./activities";
import behaviour from "./behaviour";
import health from "./health";
import office from "./office";
import transport from "./transport";
import stores from "./stores";

/** In the order they run: later ones read what earlier ones made (people first: classes need teachers, fees need guardians' children). */
export const MODULES: DemoModule[] = [people, fees, timetable, exams, classroom, announcements, activities, behaviour, health, office, transport, stores];
