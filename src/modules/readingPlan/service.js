import { localizeListPreviews } from '../admin/listPreview.js';
import { localizePlanLabels } from './displayLabels.js';
import { serializeBigInt } from "../../utils/helpers.js";
import { prisma } from "../../config/db.js";
import { generatePlanId } from "../../utils/helpers.js";
import { changedFields } from "../../utils/rowPatch.js";
import { cache } from "../../services/cacheService.js";
import { translateText, translateMany } from "../../utils/translator.js";
import { utcToday } from "../../utils/dates.js";
import { assignmentChapters, assignmentContains, catalogPassages } from "../exegesis/catalog.js";
import { labPlanConflict, publishedLabStudies } from "./labStudies.js";
import { finishReadingSetup } from '../exegesis/readerSetup.js';

const planTransaction = async action => {
  try {
    return await prisma.$transaction(action, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2034") return { status: 409, message: "The reading plan changed. Reload and try again." };
    throw error;
  }
};

export const createReadingPlan = async (data, userId) => {
  const {
    title,
    description,
    totalDays,
    questionsEnabled,
    category,
    difficulty,
  } = data;
  if (!title || !totalDays)
    return { status: 400, message: "Title and totalDays are required" };

  const planId = generatePlanId();
  console.log("📝 Creating reading plan:", {
    planId,
    title,
    totalDays,
    userId,
  });
  const readingPlan = await prisma.readingPlan.create({
    data: {
      planId,
      title,
      description,
      totalDays,
      questionsEnabled: questionsEnabled || false,
      category,
      difficulty,
      isActive: true,
      createdBy: userId,
    },
  });

  return {
    status: 200,
    message: "Reading plan created successfully",
    data: serializeBigInt(readingPlan),
  };
};

export const deleteReadingPlan = async (data) => {
  const { planId } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  return planTransaction(async db => {
    const studies = await publishedLabStudies(db, planId);
    if (studies.length) return labPlanConflict(studies);
    await db.readingPlan.delete({ where: { planId } });
    return { status: 200, message: "Reading plan deleted successfully" };
  });
};

export const addDailyAssignment = async (data, userId) => {
  const { planId, dayNumber, title, chapters, reflectionQuestions } = data;
  if (!planId || !dayNumber || !chapters)
    return {
      status: 400,
      message: "planId, dayNumber, and chapters are required",
    };

  return planTransaction(async db => {
    const studies = (await publishedLabStudies(db, planId)).filter(study => catalogPassages(study)[dayNumber - 1]);
    if (studies.length) return labPlanConflict(studies);
    const assignment = await db.dailyAssignment.create({ data: {
      planId,
      dayNumber,
      title,
      chaptersJson: JSON.stringify(chapters),
      reflectionQuestions: reflectionQuestions
        ? JSON.stringify(reflectionQuestions)
        : null,
      createdBy: userId,
    } });
    return { status: 200, message: "Daily assignment added successfully", data: serializeBigInt(assignment) };
  });
};

export const addQuizQuestions = async (data, userId) => {
  const { planId, dayNumber, questions } = data;
  if (!planId || !dayNumber || !questions || !Array.isArray(questions))
    return {
      status: 400,
      message: "planId, dayNumber, and questions array are required",
    };

  const createdQuestions = await Promise.all(
    questions.map((q) =>
      prisma.quizQuestion.create({
        data: {
          planId,
          dayNumber,
          question: q.question,
          optionsJson: JSON.stringify(q.options),
          correctAnswer: q.correctAnswer,
          explanation: q.explanation,
          createdBy: userId,
        },
      }),
    ),
  );

  return {
    status: 200,
    message: "Quiz questions added successfully",
    data: serializeBigInt(createdQuestions),
  };
};

export const getAllReadingPlans = async (data, userId = null, isadmin = false) => {
  const { category, page = 1, pageSize = 10, lang = 'en' } = data;
  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 10, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  // Admins can see all plans, regular users only see active plans
  const whereClause = isadmin ? {} : { isActive: true };
  if (category) whereClause.category = category;

  // Cache the base plans list (non-user-specific) for 60 seconds
  const cacheKey = `all:${isadmin ? 'admin' : 'user'}:${category || 'all'}:${pageNum}:${pageSizeNum}`;
  const plansCache = await cache.get('reading-plans', cacheKey);

  let plans, totalCount;
  if (plansCache) {
    plans = plansCache.plans;
    totalCount = plansCache.totalCount;
  } else {
    const result = await Promise.all([
      prisma.readingPlan.findMany({
        where: whereClause,
        skip: offset,
        take: pageSizeNum,
        orderBy: { createdOn: "desc" },
      }),
      prisma.readingPlan.count({ where: whereClause }),
    ]);
    plans = result[0];
    totalCount = result[1];
    await cache.set('reading-plans', cacheKey, { plans, totalCount }, 60);
  }

  let userProgressList = [];
  if (userId) {
    userProgressList = await prisma.userPlanProgress.findMany({
      where: { userId },
      select: {
        planId: true,
        completedDaysJson: true,
        streak: true,
        isCompleted: true,
        startDate: true,
        lastCompletedDate: true,
        completedDate: true,
      },
    });
  }

  const userProgressMap = new Map(userProgressList.map((p) => [p.planId, p]));

  // Translate user-generated fields for non-English languages
  const previewOnly = isadmin && data.listPreview === true;
  const [translatedTitles, translatedDescs] = previewOnly ? [[], []] : await Promise.all([
    translateMany(plans.map((p) => p.title || ''), lang),
    translateMany(plans.map((p) => p.description || ''), lang),
  ]);

  const plansWithUserProgress = plans.map((plan, i) => {
    const userProgress = userProgressMap.get(plan.planId);
    return {
      ...serializeBigInt(plan),
      title: translatedTitles[i] || plan.title,
      description: translatedDescs[i] || plan.description,
      isStarted: !!userProgress,
      userCompletedDays: userProgress?.completedDaysJson
        ? JSON.parse(userProgress.completedDaysJson)
        : [],
      userStreak: userProgress?.streak || 0,
      userIsCompleted: userProgress?.isCompleted || false,
      userStartDate: userProgress?.startDate?.toISOString() || null,
      userLastCompletedDate:
        userProgress?.lastCompletedDate?.toISOString() || null,
      userCompletedDate: userProgress?.completedDate?.toISOString() || null,
    };
  });

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  return {
    status: 200,
    message: "Reading plans fetched successfully",
    data: serializeBigInt({
      plans: previewOnly
        ? await localizeListPreviews(plansWithUserProgress, lang, 'plan')
        : await localizePlanLabels(plansWithUserProgress, lang),
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
    }),
  };
};

export const getPlansByCategory = async (data) => {
  const { category, lang = 'en' } = data;
  if (!category) return { status: 400, message: "Category is required" };

  const plans = await cache.getOrSet(
    'reading-plans',
    `category:${category}`,
    () =>
      prisma.readingPlan.findMany({
        where: { category, isActive: true },
        orderBy: { createdOn: "desc" },
      }),
    300,
  );

  const serialized = serializeBigInt(plans);

  if (lang !== 'en') {
    const [translatedTitles, translatedDescs] = await Promise.all([
      translateMany(serialized.map((p) => p.title || ''), lang),
      translateMany(serialized.map((p) => p.description || ''), lang),
    ]);
    serialized.forEach((p, i) => {
      p.title = translatedTitles[i] || p.title;
      p.description = translatedDescs[i] || p.description;
    });
  }

  return {
    status: 200,
    message: "Reading plans fetched successfully",
    data: await localizePlanLabels(serialized, lang),
  };
};

export const startReadingPlan = async (data, userId) => {
  if (data.setup !== undefined) return finishReadingSetup(userId, data, 'plan');
  const { planId, lang = 'en' } = data;

  if (!planId) return { status: 400, message: "Plan ID is required" };
  if (!userId || typeof userId !== "string" || userId.length < 5) {
    console.log("❌ startReadingPlan: Invalid userId:", userId);
    return {
      status: 401,
      message: "Authentication required. Please log in again.",
    };
  }

  const plan = await prisma.readingPlan.findUnique({ where: { planId } });

  if (!plan) return { status: 404, message: "Reading plan not found" };

  // Check for this specific user
  const userProgress = await prisma.userPlanProgress.findUnique({
    where: { userId_planId: { userId, planId } },
  });

  if (userProgress) {
    let msg = `You already have progress in "${plan.title}". Loading...`;
    if (lang !== 'en') {
      msg = await translateText(msg, lang);
    }
    return {
      status: 200,
      message: msg,
      data: serializeBigInt(userProgress),
    };
  }

  const progress = await prisma.userPlanProgress.create({
    data: {
      userId,
      planId,
      startDate: new Date(),
      completedDaysJson: "[]",
      streak: 0,
      isCompleted: false,
      createdBy: userId,
    },
  });


  return {
    status: 200,
    message: "Reading plan started successfully",
    data: serializeBigInt(progress),
  };
};

export const getUserProgress = async (userId, lang = 'en') => {
  const progress = await prisma.userPlanProgress.findMany({
    where: { userId },
    include: { readingPlan: true },
    orderBy: { startDate: "desc" },
  });

  const serialized = serializeBigInt(progress);
  if (serialized.length > 0 && lang !== 'en') {
    const planTitles = serialized.map((p) => p.readingPlan?.title || '');
    const planDescs = serialized.map((p) => p.readingPlan?.description || '');
    const [translatedTitles, translatedDescs, localizedPlans] = await Promise.all([
      translateMany(planTitles, lang),
      translateMany(planDescs, lang),
      localizePlanLabels(serialized.map(row => row.readingPlan), lang),
    ]);
    serialized.forEach((p, i) => {
      if (p.readingPlan) {
        p.readingPlan = localizedPlans[i];
        p.readingPlan.title = translatedTitles[i] || p.readingPlan.title;
        p.readingPlan.description = translatedDescs[i] || p.readingPlan.description;
      }
    });
  }

  return {
    status: 200,
    message: "User progress fetched successfully",
    data: serialized,
  };
};

export const getUserPlans = async (userId, lang = 'en') => {
  const userPlans = await prisma.userPlanProgress.findMany({
    where: { userId },
    include: { readingPlan: { include: { dailyAssignments: { select: { dayNumber: true } } } } },
    orderBy: { startDate: "desc" },
  });

  let plans = userPlans.map((up) => {
    const completedDays = up.completedDaysJson
      ? JSON.parse(up.completedDaysJson)
      : [];
    const completed = new Set(completedDays.map(Number));
    const available = up.readingPlan.dailyAssignments.map(({ dayNumber }) => dayNumber)
      .filter(day => day >= 1 && day <= up.readingPlan.totalDays).sort((a, b) => a - b);
    return {
      planId: up.readingPlan.planId,
      planName: up.readingPlan.title,
      description: up.readingPlan.description,
      totalDays: up.readingPlan.totalDays,
      startDate: up.startDate,
      readingDays: up.readingDays,
      readingsPerDay: up.readingsPerDay,
      endDate: up.completedDate,
      lastCompletedDate: up.lastCompletedDate,
      completedDays: completed.size,
      completedDayNumbers: [...completed],
      availableDayNumbers: available,
      nextDay: available.find(day => !completed.has(day)) ?? null,
      isActive: up.readingPlan.isActive,
      isCompleted: up.isCompleted,
      streak: up.streak,
    };
  });

  if (lang !== 'en' && plans.length > 0) {
    const planNames = plans.map((p) => p.planName || '');
    const planDescs = plans.map((p) => p.description || '');
    const [translatedNames, translatedDescs] = await Promise.all([
      translateMany(planNames, lang),
      translateMany(planDescs, lang),
    ]);
    plans = plans.map((p, i) => ({
      ...p,
      planName: translatedNames[i] || p.planName,
      description: translatedDescs[i] || p.description,
    }));
  }

  return {
    status: 200,
    message: "User plans fetched successfully",
    data: plans,
  };
};

export const getUserPlanProgress = async (data, userId) => {
  const { planId, lang = 'en' } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  const progress = await prisma.userPlanProgress.findUnique({
    where: { userId_planId: { userId, planId } },
    include: { readingPlan: true },
  });
  if (!progress)
    return { status: 404, message: "No progress found for this plan" };

  const serialized = serializeBigInt(progress);

  if (lang !== 'en' && serialized.readingPlan) {
    const [tTitle, tDesc, [localized]] = await Promise.all([
      translateText(serialized.readingPlan.title || '', lang),
      translateText(serialized.readingPlan.description || '', lang),
      localizePlanLabels([serialized.readingPlan], lang),
    ]);
    serialized.readingPlan = localized;
    serialized.readingPlan.title = tTitle || serialized.readingPlan.title;
    serialized.readingPlan.description = tDesc || serialized.readingPlan.description;
  }

  return {
    status: 200,
    message: "Plan progress fetched successfully",
    data: serialized,
  };
};

export const getDailyAssignment = async (data, userId = null) => {
  const { planId, dayNumber, lang = 'en' } = data;
  if (!planId || !dayNumber)
    return { status: 400, message: "Plan ID and day number are required" };

  // Cache the base assignment + quiz questions (non-user-specific) for 5 minutes
  const base = await cache.getOrSet(
    'reading-plans',
    `assignment:${planId}:${dayNumber}`,
    async () => {
      const assignment = await prisma.dailyAssignment.findFirst({
        where: { planId, dayNumber },
      });
      if (!assignment) return null;

      const quizQuestions = await prisma.quizQuestion.findMany({
        where: { planId, dayNumber },
      });

      return { assignment, quizQuestions };
    },
    300,
  );

  if (!base)
    return { status: 404, message: "No assignment found for this day" };

  const { assignment, quizQuestions } = base;

  // Check if user has completed this day
  let completed = false;
  if (userId) {
    const progress = await prisma.userPlanProgress.findUnique({
      where: { userId_planId: { userId, planId } },
    });
    if (progress?.completedDaysJson) {
      const completedDays = JSON.parse(progress.completedDaysJson);
      completed = completedDays.includes(dayNumber);
    }
  }

  // Fetch user's previous answers if logged in
  let userAnswers = [];
  if (userId) {
    userAnswers = await prisma.userQuizAnswer.findMany({
      where: { userId, planId, dayNumber },
    });
  }

  const userAnswersMap = new Map(
    userAnswers.map((ua) => [ua.questionId.toString(), ua]),
  );

  const questionsWithUserAnswer = quizQuestions.map((q) => {
    const userAnswer = userAnswersMap.get(q.id.toString());
    return {
      questionId: q.id,
      id: q.id,
      question: q.question,
      options: q.optionsJson ? JSON.parse(q.optionsJson) : [],
      explanation: q.explanation,
      userAnswer: userAnswer ? userAnswer.userAnswer : null,
      isCorrect: userAnswer ? userAnswer.isCorrect : null,
      numberAttempt: userAnswer ? userAnswer.numberAttempt : null,
    };
  });

  const rawReflections = assignment.reflectionQuestions
    ? JSON.parse(assignment.reflectionQuestions)
    : [];

  // Collect all quiz text that needs translation
  const rawQuestions = questionsWithUserAnswer.map((q) => q.question);
  const rawOptions = questionsWithUserAnswer.flatMap((q) => q.options);
  const rawExplanations = questionsWithUserAnswer.map((q) => q.explanation || '');

  const [
    [translatedTitle],
    translatedReflections,
    translatedQuestions,
    translatedOptions,
    translatedExplanations,
  ] = await Promise.all([
    translateMany([assignment.title || ''], lang),
    translateMany(rawReflections, lang),
    translateMany(rawQuestions, lang),
    translateMany(rawOptions, lang),
    translateMany(rawExplanations, lang),
  ]);

  // Re-map options back per question
  let optOffset = 0;
  const translatedQuestionsWithUserAnswer = questionsWithUserAnswer.map((q, qi) => {
    const optCount = q.options.length;
    const opts = translatedOptions.slice(optOffset, optOffset + optCount);
    optOffset += optCount;
    return {
      ...q,
      question: translatedQuestions[qi] || q.question,
      options: opts.length ? opts : q.options,
      explanation: translatedExplanations[qi] || q.explanation,
    };
  });

  const parsed = {
    ...assignment,
    title: translatedTitle || assignment.title,
    chapters: assignment.chaptersJson
      ? JSON.parse(assignment.chaptersJson)
      : [],
    reflectionQuestions: translatedReflections,
    quizQuestions: serializeBigInt(translatedQuestionsWithUserAnswer),
    completed,
  };
  return {
    status: 200,
    message: "Daily assignment fetched successfully",
    data: serializeBigInt(parsed),
  };
};

export const getAllDailyAssignments = async (data) => {
  const { planId, lang = 'en' } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  const assignments = await cache.getOrSet(
    'reading-plans',
    `assignments:${planId}`,
    () =>
      prisma.dailyAssignment.findMany({
        where: { planId },
        orderBy: { dayNumber: "asc" },
      }),
    300,
  );

  // Parse JSON fields on every assignment
  const parsed = assignments.map((a) => ({
    ...a,
    chapters: a.chaptersJson ? JSON.parse(a.chaptersJson) : [],
    reflectionQuestions: a.reflectionQuestions ? JSON.parse(a.reflectionQuestions) : [],
  }));

  if (lang !== 'en') {
    const allTitles = parsed.map((a) => a.title || '');
    const allReflections = parsed.flatMap((a) => a.reflectionQuestions);

    const [translatedTitles, translatedReflections] = await Promise.all([
      translateMany(allTitles, lang),
      translateMany(allReflections, lang),
    ]);

    let reflIdx = 0;
    return {
      status: 200,
      message: "All assignments fetched successfully",
      data: parsed.map((a, i) => {
        const rCount = a.reflectionQuestions.length;
        const tRefls = translatedReflections.slice(reflIdx, reflIdx + rCount);
        reflIdx += rCount;
        return {
          ...a,
          title: translatedTitles[i] || a.title,
          reflectionQuestions: tRefls.length ? tRefls : a.reflectionQuestions,
        };
      }),
    };
  }

  return {
    status: 200,
    message: "All assignments fetched successfully",
    data: parsed,
  };
};

export const markDayCompleted = async (data, userId) => planTransaction(async db => {
  const { planId, dayNumber } = data;
  if (typeof planId !== 'string' || !planId || !Number.isInteger(dayNumber) || dayNumber < 1)
    return { status: 400, message: "Plan ID and day number are required" };

  const progress = await db.userPlanProgress.findUnique({
    where: { userId_planId: { userId, planId } },
  });
  if (!progress)
    return { status: 404, message: "You have not started this plan" };

  const completedDays = progress.completedDaysJson
    ? JSON.parse(progress.completedDaysJson)
    : [];
  if (completedDays.includes(dayNumber))
    return { status: 200, message: "This day is already completed", data: serializeBigInt(progress) };

  const plan = await db.readingPlan.findUnique({ where: { planId } });
  if (!plan?.isActive || dayNumber > plan.totalDays ||
      !await db.dailyAssignment.findFirst({ where: { planId, dayNumber }, select: { id: true } }))
    return { status: 400, message: "Invalid daily assignment" };
  completedDays.push(dayNumber);
  const isCompleted = completedDays.length >= plan.totalDays;

  const today = new Date();
  let newStreak = progress.streak;
  if (progress.lastCompletedDate) {
    const lastDate = new Date(progress.lastCompletedDate);
    const diffDays = Math.floor((today - lastDate) / (1000 * 60 * 60 * 24));
    if (diffDays === 1) newStreak += 1;
    else if (diffDays > 1) newStreak = 1;
  } else {
    newStreak = 1;
  }

  const updatedProgress = await db.userPlanProgress.update({
    where: { id: progress.id },
    data: {
      completedDaysJson: JSON.stringify(completedDays),
      lastCompletedDate: today,
      streak: newStreak,
      isCompleted,
      completedDate: isCompleted ? today : null,
    },
  });


  return {
    status: 200,
    message: "Day marked as completed",
    data: serializeBigInt(updatedProgress),
  };
});

export const submitQuizAnswer = async (data, userId) => {
  let { planId, dayNumber, questionId, userAnswer, lang = 'en' } = data;
  console.log("📥 submitQuizAnswer INPUT:", {
    planId,
    dayNumber,
    questionId,
    userAnswer,
    userId,
  });

  // Parse planId - must be a string
  if (planId !== undefined) planId = String(planId).trim();
  if (!planId) {
    console.log("❌ planId missing or empty");
  }

  // Parse dayNumber - convert string/number to number
  let dayNum = null;
  if (dayNumber !== undefined && dayNumber !== null) {
    if (typeof dayNumber === "number") {
      dayNum = dayNumber;
    } else if (typeof dayNumber === "string") {
      dayNum = parseInt(dayNumber.trim(), 10);
    }
  }
  if (!dayNum || isNaN(dayNum)) {
    console.log("❌ dayNum invalid:", dayNumber, "parsed:", dayNum);
  }

  // Parse questionId - convert to number
  let qId = null;
  if (questionId !== undefined && questionId !== null) {
    if (typeof questionId === "number") {
      qId = questionId;
    } else if (typeof questionId === "string") {
      qId = parseInt(questionId.trim(), 10);
    }
  }
  if (!qId || isNaN(qId)) {
    console.log("❌ questionId invalid:", questionId, "parsed:", qId);
  }

  // Parse userAnswer - could be 0 (which is valid)
  let answerIdx = null;
  if (userAnswer !== undefined && userAnswer !== null) {
    if (typeof userAnswer === "number") {
      answerIdx = userAnswer;
    } else if (typeof userAnswer === "string") {
      answerIdx = parseInt(userAnswer.trim(), 10);
    }
  }
  if (answerIdx === null || answerIdx === undefined || isNaN(answerIdx)) {
    console.log("❌ userAnswer invalid:", userAnswer, "parsed:", answerIdx);
  }

  // Validation
  if (
    !planId ||
    !dayNum ||
    isNaN(dayNum) ||
    !qId ||
    isNaN(qId) ||
    answerIdx === null ||
    isNaN(answerIdx)
  ) {
    console.log("❌ Validation failed:", { planId, dayNum, qId, answerIdx });
    return {
      status: 400,
      message: "planId, dayNumber, questionId, and userAnswer are required",
    };
  }

  // Use parsed values
  console.log("✅ Using validated data:", {
    planId,
    dayNumber: dayNum,
    questionId: qId,
    userAnswer: answerIdx,
  });

  const question = await prisma.quizQuestion.findUnique({
    where: { id: BigInt(qId) },
  });
  if (!question) return { status: 404, message: "Quiz question not found" };

  const isCorrect = question.correctAnswer === answerIdx;
  const existingAnswer = await prisma.userQuizAnswer.findUnique({
    where: { userId_questionId: { userId, questionId: BigInt(qId) } },
  });

  let answer;
  if (existingAnswer) {
    answer = await prisma.userQuizAnswer.update({
      where: { id: existingAnswer.id },
      data: {
        userAnswer: answerIdx,
        isCorrect,
        numberAttempt: (existingAnswer.numberAttempt || 0) + 1,
      },
    });
  } else {
    answer = await prisma.userQuizAnswer.create({
      data: {
        userId,
        planId,
        dayNumber: dayNum,
        questionId: BigInt(qId),
        userAnswer: answerIdx,
        isCorrect,
        numberAttempt: 1,
      },
    });
  }

  let explanation = question.explanation;
  if (lang !== 'en' && explanation) {
    explanation = await translateText(explanation, lang);
  }

  return {
    status: 200,
    message: "Quiz answer submitted",
    data: {
      ...serializeBigInt(answer),
      isCorrect,
      correctAnswer: question.correctAnswer,
      explanation,
    },
  };
};

export const getQuizQuestions = async (data) => {
  const { planId, dayNumber, lang = 'en' } = data;
  if (!planId || !dayNumber)
    return { status: 400, message: "Plan ID and day number are required" };

  const questions = await cache.getOrSet(
    'reading-plans',
    `quiz:${planId}:${dayNumber}`,
    () =>
      prisma.quizQuestion.findMany({
        where: { planId, dayNumber },
      }),
    300,
  );

  const questionsWithoutAnswer = questions.map(({ correctAnswer, ...q }) => q);
  const serialized = serializeBigInt(questionsWithoutAnswer);

  if (lang !== 'en' && serialized.length > 0) {
    const rawQuestions = serialized.map((q) => q.question || '');
    const rawOptions = serialized.flatMap((q) => (q.optionsJson ? JSON.parse(q.optionsJson) : []));
    const rawExplanations = serialized.map((q) => q.explanation || '');

    const [translatedQuestions, translatedOptions, translatedExplanations] = await Promise.all([
      translateMany(rawQuestions, lang),
      translateMany(rawOptions, lang),
      translateMany(rawExplanations, lang),
    ]);

    let optIdx = 0;
    serialized.forEach((q, i) => {
      const parsedOptions = q.optionsJson ? JSON.parse(q.optionsJson) : [];
      const optCount = parsedOptions.length;
      const tOptions = translatedOptions.slice(optIdx, optIdx + optCount);
      optIdx += optCount;
      q.question = translatedQuestions[i] || q.question;
      q.optionsJson = tOptions.length ? JSON.stringify(tOptions) : q.optionsJson;
      q.explanation = translatedExplanations[i] || q.explanation;
    });
  }

  return {
    status: 200,
    message: "Quiz questions fetched successfully",
    data: serialized,
  };
};

export const getQuizStatistics = async (data, userId) => {
  const { planId } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  const answers = await prisma.userQuizAnswer.findMany({
    where: { userId, planId },
  });
  const totalQuestions = answers.length;
  const correctAnswers = answers.filter((a) => a.isCorrect).length;
  const accuracy =
    totalQuestions > 0
      ? Math.round((correctAnswers / totalQuestions) * 100)
      : 0;

  return {
    status: 200,
    message: "Quiz statistics fetched successfully",
    data: { totalQuestions, correctAnswers, accuracy, answers },
  };
};

async function patchReadingContent(table, where, fields, userId) {
  const current = await table.findUnique({ where });
  if (!current) return null;
  const patch = changedFields(current, fields);
  return Object.keys(patch).length
    ? table.update({ where, data: { ...patch, updatedOn: new Date(), updatedBy: userId } })
    : current;
}

export const updateReadingPlan = async (data, userId) => {
  const {
    planId,
    title,
    description,
    totalDays,
    questionsEnabled,
    category,
    difficulty,
    isActive,
  } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  const updateData = {};
  if (title) updateData.title = title;
  if (description !== undefined) updateData.description = description;
  if (totalDays) updateData.totalDays = totalDays;
  if (questionsEnabled !== undefined)
    updateData.questionsEnabled = questionsEnabled;
  if (category !== undefined) updateData.category = category;
  if (difficulty !== undefined) updateData.difficulty = difficulty;
  if (isActive !== undefined) updateData.isActive = isActive;
  const update = async db => {
    if (isActive === false || totalDays) {
      const studies = (await publishedLabStudies(db, planId)).filter(study =>
        isActive === false || catalogPassages(study).length > totalDays
      );
      if (studies.length) return labPlanConflict(studies);
    }
    const plan = await patchReadingContent(db.readingPlan, { planId }, updateData, userId);
    if (!plan) return { status: 404, message: "Reading plan not found" };
    return { status: 200, message: "Reading plan updated successfully", data: serializeBigInt(plan) };
  };
  return isActive === false || totalDays ? planTransaction(update) : update(prisma);
};

export const updateQuizQuestion = async (data, userId) => {
  const { questionId, question, options, correctAnswer, explanation } = data;
  if (!questionId) return { status: 400, message: "Question ID is required" };

  const updateData = {};
  if (question) updateData.question = question;
  if (options) updateData.optionsJson = JSON.stringify(options);
  if (correctAnswer !== undefined) updateData.correctAnswer = correctAnswer;
  if (explanation !== undefined) updateData.explanation = explanation;
  const updatedQuestion = await patchReadingContent(prisma.quizQuestion, { id: BigInt(questionId) }, updateData, userId);
  if (!updatedQuestion) return { status: 404, message: "Quiz question not found" };

  return {
    status: 200,
    message: "Quiz question updated successfully",
    data: serializeBigInt(updatedQuestion),
  };
};

export const deleteQuizQuestion = async (data) => {
  const { questionId } = data;
  if (!questionId) return { status: 400, message: "Question ID is required" };

  await prisma.quizQuestion.delete({ where: { id: BigInt(questionId) } });
  return { status: 200, message: "Quiz question deleted successfully" };
};

export const updateDailyAssignment = async (data, userId) => {
  const { assignmentId, title, chapters, reflectionQuestions } = data;
  if (!assignmentId)
    return { status: 400, message: "Assignment ID is required" };

  const updateData = {};
  if (title !== undefined) updateData.title = title;
  if (chapters) updateData.chaptersJson = JSON.stringify(chapters);
  if (reflectionQuestions !== undefined)
    updateData.reflectionQuestions = reflectionQuestions
      ? JSON.stringify(reflectionQuestions)
      : null;
  const where = { id: BigInt(assignmentId) };
  const update = async db => {
    if (chapters) {
      const current = await db.dailyAssignment.findUnique({ where });
      if (!current) return { status: 404, message: "Daily assignment not found" };
      const updatedChapters = assignmentChapters(updateData);
      const studies = (await publishedLabStudies(db, current.planId)).filter(study => {
        const passage = catalogPassages(study)[current.dayNumber - 1];
        return passage && !assignmentContains(updatedChapters, passage);
      });
      if (studies.length) return labPlanConflict(studies);
    }
    const assignment = await patchReadingContent(db.dailyAssignment, where, updateData, userId);
    if (!assignment) return { status: 404, message: "Daily assignment not found" };
    return { status: 200, message: "Daily assignment updated successfully", data: serializeBigInt(assignment) };
  };
  return chapters ? planTransaction(update) : update(prisma);
};

export const getPlanDetail = async (data, userId = null) => {
  const { planId, lang = 'en' } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  // Cache the plan structure (non-user-specific) for 5 minutes
  const structure = await cache.getOrSet(
    'reading-plans',
    `structure:${planId}`,
    async () => {
      const plan = await prisma.readingPlan.findUnique({ where: { planId } });
      if (!plan) return null;

      const [assignments, questions] = await Promise.all([
        prisma.dailyAssignment.findMany({
          where: { planId },
          orderBy: { dayNumber: "asc" },
        }),
        prisma.quizQuestion.findMany({ where: { planId } }),
      ]);

      return { plan, assignments, questions };
    },
    300,
  );

  if (!structure) return { status: 404, message: "Reading plan not found" };

  const { plan, assignments, questions } = structure;

  let userProgress = null;
  let userQuizStats = null;

  if (userId) {
    userProgress = await prisma.userPlanProgress.findUnique({
      where: { userId_planId: { userId, planId } },
    });

    if (userProgress) {
      const userAnswers = await prisma.userQuizAnswer.findMany({
        where: { userId, planId },
      });

      const totalAnswered = userAnswers.length;
      const correctAnswers = userAnswers.filter((a) => a.isCorrect).length;
      const accuracy =
        totalAnswered > 0
          ? Math.round((correctAnswers / totalAnswered) * 100)
          : 0;

      userQuizStats = {
        totalAnswered,
        correctAnswers,
        accuracy,
      };
    }
  }

  const completedDays = userProgress?.completedDaysJson
    ? JSON.parse(userProgress.completedDaysJson)
    : [];
  const completedDaysCount = completedDays.length;
  const totalDays = plan.totalDays;
  const completionPercentage =
    totalDays > 0 ? Math.round((completedDaysCount / totalDays) * 100) : 0;

  const daysSinceStarted = userProgress?.startDate
    ? Math.floor(
        (new Date() - new Date(userProgress.startDate)) / (1000 * 60 * 60 * 24),
      )
    : null;

  const daysSinceLastActivity = userProgress?.lastCompletedDate
    ? Math.floor(
        (new Date() - new Date(userProgress.lastCompletedDate)) /
          (1000 * 60 * 60 * 24),
      )
    : null;

  const isCompleted = userProgress?.isCompleted ?? false;
  const started = !!userProgress;

  const avgDaysPerCompletion =
    completedDaysCount > 0 && daysSinceStarted
      ? Math.round(daysSinceStarted / completedDaysCount)
      : null;

  const estimatedDaysToComplete =
    !isCompleted && completedDaysCount > 0
      ? totalDays - completedDaysCount
      : null;

  const assignmentsWithContent = assignments.map((a) => ({
    id: a.id,
    dayNumber: a.dayNumber,
    title: a.title,
    chapters: a.chaptersJson ? JSON.parse(a.chaptersJson) : [],
    reflectionQuestions: a.reflectionQuestions
      ? JSON.parse(a.reflectionQuestions)
      : [],
  }));

  const questionsByDay = questions.reduce((acc, q) => {
    if (!acc[q.dayNumber]) acc[q.dayNumber] = [];
    acc[q.dayNumber].push({
      id: q.id,
      question: q.question,
      options: q.optionsJson ? JSON.parse(q.optionsJson) : [],
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
    });
    return acc;
  }, {});

  const days = Array.from({ length: totalDays }, (_, i) => {
    const dayNum = i + 1;
    const assignment = assignmentsWithContent.find(
      (a) => a.dayNumber === dayNum,
    );
    return {
      dayNumber: dayNum,
      title: assignment?.title ?? "",
      chapters: assignment?.chapters ?? [],
      reflectionQuestions: assignment?.reflectionQuestions ?? [],
      quizQuestions: questionsByDay[dayNum] ?? [],
      exists: !!assignment,
    };
  });

  // Translate user-generated fields shown on the UI
  let planTitle = plan.title;
  let planDescription = plan.description;
  let translatedDays = days;

  if (lang !== 'en') {
    // Plan-level strings
    const [[tTitle], [tDesc]] = await Promise.all([
      translateMany([plan.title || ''], lang),
      translateMany([plan.description || ''], lang),
    ]);
    planTitle = tTitle || plan.title;
    planDescription = tDesc || plan.description;

    // Per-day: titles, reflectionQuestions, quiz question texts and options
    const dayTitles = days.map((d) => d.title);
    const allReflections = days.flatMap((d) => d.reflectionQuestions);
    const allQuizQuestions = days.flatMap((d) => d.quizQuestions.map((q) => q.question));
    const allQuizOptions = days.flatMap((d) => d.quizQuestions.flatMap((q) => q.options));
    const allQuizExplanations = days.flatMap((d) =>
      d.quizQuestions.map((q) => q.explanation || ''),
    );

    const [tDayTitles, tReflections, tQuizQuestions, tQuizOptions, tQuizExplanations] = await Promise.all([
      translateMany(dayTitles, lang),
      translateMany(allReflections, lang),
      translateMany(allQuizQuestions, lang),
      translateMany(allQuizOptions, lang),
      translateMany(allQuizExplanations, lang),
    ]);

    let reflIdx = 0;
    let quizQIdx = 0;
    let quizOptIdx = 0;

    translatedDays = days.map((d, di) => {
      const rCount = d.reflectionQuestions.length;
      const tRefls = tReflections.slice(reflIdx, reflIdx + rCount);
      reflIdx += rCount;

      const translatedQuizQuestions = d.quizQuestions.map((q) => {
        const tQuestion = tQuizQuestions[quizQIdx++] || q.question;
        const tExplanation = tQuizExplanations[quizQIdx - 1] || q.explanation;
        const oCount = q.options.length;
        const tOptions = tQuizOptions.slice(quizOptIdx, quizOptIdx + oCount);
        quizOptIdx += oCount;
        return {
          ...q,
          question: tQuestion,
          options: tOptions.length ? tOptions : q.options,
          explanation: tExplanation,
        };
      });

      return {
        ...d,
        title: tDayTitles[di] || d.title,
        reflectionQuestions: tRefls.length ? tRefls : d.reflectionQuestions,
        quizQuestions: translatedQuizQuestions,
      };
    });
  }

  const response = {
    planId: plan.planId,
    plan_db_id: plan.id,
    title: planTitle,
    description: planDescription,
    category: plan.category,
    difficulty: plan.difficulty,
    total_days: totalDays,
    total_assignments: assignments.length,
    total_quiz_questions: questions.length,
    questions_enabled: plan.questionsEnabled,
    is_active: plan.isActive,
    plan_created_on: plan.createdOn,

    started,
    is_completed: isCompleted,
    completed_date: userProgress?.completedDate?.toISOString() ?? null,
    completion_percentage: completionPercentage,
    completed_days_count: completedDaysCount,
    completed_days_json: userProgress?.completedDaysJson ?? null,
    progress_id: userProgress?.id ?? null,
    user_id: userProgress?.userId ?? null,
    start_date: userProgress?.startDate?.toISOString() ?? null,
    last_completed_date: userProgress?.lastCompletedDate?.toISOString() ?? null,
    days_since_started: daysSinceStarted,
    days_since_last_activity: daysSinceLastActivity,
    estimated_days_to_complete: estimatedDaysToComplete,
    avg_days_per_completion: avgDaysPerCompletion,
    streak: userProgress?.streak ?? null,

    user_answered_questions: userQuizStats?.totalAnswered ?? 0,
    user_correct_answers: userQuizStats?.correctAnswers ?? 0,
    quiz_accuracy_percentage: userQuizStats?.accuracy ?? 0,

    days: translatedDays,
  };

  return {
    status: 200,
    message: "Plan detail fetched successfully",
    data: serializeBigInt((await localizePlanLabels([response], lang))[0]),
  };
};

export const removeReadingPlan = async (data, userId) => {
  const { planId } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  const progress = await prisma.userPlanProgress.findUnique({
    where: { userId_planId: { userId, planId } },
  });
  if (!progress)
    return { status: 404, message: "No progress found for this plan" };

  // Delete all user's quiz answers for this plan
  await prisma.userQuizAnswer.deleteMany({ where: { userId, planId } });

  // Delete all user's read history related to this plan's chapters
  // We identify them by the plan's chapters to clean up activities
  const planChapters = progress.completedDaysJson ? JSON.parse(progress.completedDaysJson) : [];
  if (planChapters.length > 0) {
    // Note: We keep global read history but could optionally filter here
    // For "removing a plan", we typically just clear progress and quiz data.
    // However, to satisfy "remove all user activities about that place progress":
    await prisma.activity.deleteMany({ 
      where: { 
        userId, 
        action: { contains: planId } 
      } 
    });
  }

  // Delete user's plan progress
  await prisma.userPlanProgress.delete({ where: { id: progress.id } });
  return { status: 200, message: "Reading plan removed successfully" };
};

export const getAdminPlanStatistics = async (data) => {
  const { planId, lang = 'en' } = data;
  if (!planId) return { status: 400, message: "Plan ID is required" };

  const plan = await prisma.readingPlan.findUnique({
    where: { planId },
    include: {
      _count: {
        select: {
          dailyAssignments: true,
          quizQuestions: true,
          userPlanProgress: true,
        },
      },
    },
  });

  if (!plan) return { status: 404, message: "Reading plan not found" };

  // Get user completion stats
  const [totalStarted, totalCompleted] = await Promise.all([
    prisma.userPlanProgress.count({ where: { planId } }),
    prisma.userPlanProgress.count({ where: { planId, isCompleted: true } }),
  ]);

  const inProgress = totalStarted - totalCompleted;

  // Get quiz performance stats
  const allAnswers = await prisma.userQuizAnswer.findMany({
    where: { planId },
    select: { isCorrect: true, questionId: true },
  });

  const totalAnswers = allAnswers.length;
  const correctAnswers = allAnswers.filter((a) => a.isCorrect).length;
  const wrongAnswers = totalAnswers - correctAnswers;
  const globalAccuracy =
    totalAnswers > 0 ? Math.round((correctAnswers / totalAnswers) * 100) : 0;

  // Most difficult questions (top 5 with lowest accuracy)
  const questionPerformance = await prisma.userQuizAnswer.groupBy({
    by: ["questionId"],
    where: { planId },
    _count: { id: true },
  });

  // Since groupBy doesn't easily handle boolean ratios, we fetch and calculate
  const difficultQuestions = [];
  if (questionPerformance.length > 0) {
    const qIds = questionPerformance.map((p) => p.questionId);
    const questions = await prisma.quizQuestion.findMany({
      where: { id: { in: qIds } },
    });

    for (const q of questions) {
      const qAnswers = allAnswers.filter((a) => a.questionId === q.id);
      const qTotal = qAnswers.length;
      const qCorrect = qAnswers.filter((a) => a.isCorrect).length;
      const qAccuracy = qTotal > 0 ? Math.round((qCorrect / qTotal) * 100) : 0;

      difficultQuestions.push({
        id: q.id.toString(),
        question: q.question,
        dayNumber: q.dayNumber,
        totalAnswers: qTotal,
        accuracy: qAccuracy,
      });
    }
    difficultQuestions.sort((a, b) => a.accuracy - b.accuracy);
  }

  // ── Enrollment Trends (Last 14 days) ──────────────────────────────────
  const fourteenDaysAgo = new Date();
  fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);

  const enrollments = await prisma.userPlanProgress.findMany({
    where: { planId, startDate: { gte: fourteenDaysAgo } },
    select: { startDate: true },
  });

  const enrollmentTrend = [];
  for (let i = 0; i < 14; i++) {
    const d = utcToday(-i);
    const count = enrollments.filter((e) => {
      const ed = new Date(e.startDate);
      ed.setUTCHours(0, 0, 0, 0);
      return ed.getTime() === d.getTime();
    }).length;
    enrollmentTrend.push({ date: d.toISOString().split("T")[0], count });
  }

  // ── Completion Trends (Last 14 days) ──────────────────────────────────
  const completions = await prisma.userPlanProgress.findMany({
    where: {
      planId,
      isCompleted: true,
      completedDate: { gte: fourteenDaysAgo },
    },
    select: { completedDate: true },
  });

  const completionTrend = [];
  for (let i = 0; i < 14; i++) {
    const d = utcToday(-i);
    const count = completions.filter((c) => {
      const cd = new Date(c.completedDate);
      cd.setUTCHours(0, 0, 0, 0);
      return cd.getTime() === d.getTime();
    }).length;
    completionTrend.push({ date: d.toISOString().split("T")[0], count });
  }

  // ── Plan Structure Breakdown ──────────────────────────────────────────
  const assignments = await prisma.dailyAssignment.findMany({
    where: { planId },
    orderBy: { dayNumber: "asc" },
    select: { dayNumber: true, title: true, chaptersJson: true },
  });

  const structure = assignments.map((a) => ({
    day: a.dayNumber,
    title: a.title,
    chapters: JSON.parse(a.chaptersJson || "[]"),
  }));

  // ── User Detailed Progress ──────────────────────────────────────────
  const [userProgressDetails, userQuizAnswers] = await Promise.all([
    prisma.userPlanProgress.findMany({
      where: { planId },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            username: true,
            profilePhotoUrl: true,
          },
        },
      },
      orderBy: { startDate: "desc" },
    }),
    prisma.userQuizAnswer.findMany({
      where: { planId },
      select: { userId: true, isCorrect: true },
    }),
  ]);

  const detailedUsers = userProgressDetails
    .map((up) => {
      // Robust mapping: Handle potential null users or missing data
      if (!up.user) {
        console.warn(`⚠️ Progress record ${up.id} has no associated user.`);
        return null;
      }

      let completedDays = [];
      try {
        completedDays = up.completedDaysJson
          ? JSON.parse(up.completedDaysJson)
          : [];
      } catch (e) {
        console.error(
          `❌ Error parsing completedDaysJson for user ${up.userId}:`,
          e.message,
        );
      }

      const completionPercentage =
        plan.totalDays > 0
          ? Math.round((completedDays.length / plan.totalDays) * 100)
          : 0;

      // User specific quiz stats
      const userAnswers = userQuizAnswers.filter((a) => a.userId === up.userId);
      const userTotal = userAnswers.length;
      const userCorrect = userAnswers.filter((a) => a.isCorrect).length;
      const userWrong = userTotal - userCorrect;
      const userAccuracy =
        userTotal > 0 ? Math.round((userCorrect / userTotal) * 100) : 0;

      const cleanPhoto = up.user.profilePhotoUrl
        ? up.user.profilePhotoUrl.replace(/[`\s]/g, "")
        : null;

      return {
        userId: up.userId,
        name:
          `${up.user.firstName || ""} ${up.user.lastName || ""}`.trim() ||
          up.user.username ||
          "Unknown User",
        email: up.user.email,
        username: up.user.username,
        photo: cleanPhoto,
        startDate: up.startDate,
        lastActivity: up.lastCompletedDate,
        isCompleted: up.isCompleted,
        completedDate: up.completedDate,
        streak: up.streak || 0,
        completedDaysCount: completedDays.length,
        completionPercentage,
        quizStats: {
          total: userTotal,
          correct: userCorrect,
          wrong: userWrong,
          accuracy: userAccuracy,
        },
        status: up.isCompleted
          ? "completed"
          : completedDays.length > 0
            ? "inprogress"
            : "started",
      };
    })
    .filter((u) => u !== null); // Remove orphaned records

  // Translate top-level and structure fields
  if (lang !== 'en') {
    const [[tTitle], [tDesc], tStructureTitles, tDiffQuestions] = await Promise.all([
      translateMany([plan.title || ''], lang),
      translateMany([plan.description || ''], lang),
      translateMany(structure.map((s) => s.title || ''), lang),
      translateMany(difficultQuestions.map((q) => q.question || ''), lang),
    ]);
    plan.title = tTitle || plan.title;
    plan.description = tDesc || plan.description;
    structure.forEach((s, i) => { s.title = tStructureTitles[i] || s.title; });
    difficultQuestions.forEach((q, i) => { q.question = tDiffQuestions[i] || q.question; });
  }

  const stats = {
    planId: plan.planId,
    title: plan.title,
    description: plan.description,
    totalDays: plan.totalDays,
    isActive: plan.isActive,
    totalEnrollments: totalStarted,
    completedEnrollments: totalCompleted,
    inProgressEnrollments: inProgress,
    completionRate:
      totalStarted > 0 ? Math.round((totalCompleted / totalStarted) * 100) : 0,
    totalQuizAnswers: totalAnswers,
    totalQuizCorrect: correctAnswers,
    totalQuizWrong: wrongAnswers,
    globalQuizAccuracy: globalAccuracy,
    difficultQuestions: difficultQuestions.slice(0, 5),
    assignmentsCount: plan._count.dailyAssignments,
    questionsCount: plan._count.quizQuestions,
    enrollmentTrend: enrollmentTrend.reverse(),
    completionTrend: completionTrend.reverse(),
    structure,
    users: detailedUsers,
  };

  return {
    status: 200,
    message: "Admin statistics fetched successfully",
    data: serializeBigInt(stats),
  };
};
