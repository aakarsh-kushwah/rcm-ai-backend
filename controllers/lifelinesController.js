'use strict';

module.exports = {
  ...require('./lifelineSyncController'),
  ...require('./lifelineOverviewController'),
  ...require('./lifelineReportsController'),
  ...require('./lifelineMemberController'),
  ...require('./lifelineCrmController')
};
